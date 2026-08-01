import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import {
	getOrCreateClient,
	pullDocumentDiagnostics,
	shutdownClient,
	syncContent,
	waitForProjectLoaded,
} from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import { getServersForFile } from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getLspScratchDir, logger } from "@oh-my-pi/pi-utils";

/**
 * Lifecycle contracts against a real scripted LSP server subprocess:
 * - initialize declares callHierarchy/typeHierarchy/diagnostic capabilities.
 * - postInitNotifications fire after `initialized` with workspace tokens
 *   interpolated (solution/open XOR project/open fallback semantics).
 * - readyNotification gates waitForProjectLoaded.
 * - textDocument/diagnostic pulls feed the shared per-URI diagnostics store
 *   with resultId caching, and the diagnostics action pulls eagerly from
 *   pull-only servers.
 */

/** Relative-path file each fake server writes its `process.cwd()` into, so a
 *  test can prove which directory the server process actually ran in. */
const CWD_MARKER = "omp-cwd-marker.txt";

/** Minimal line-framed LSP server: logs every received message as JSONL. */
const FAKE_SERVER_SOURCE = `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(CWD_MARKER)}, process.cwd());
const logPath = process.argv[2];
const caps = JSON.parse(process.argv[3]);
const mode = process.argv[4];
let buf = Buffer.alloc(0);
function log(msg) { fs.appendFileSync(logPath, JSON.stringify(msg) + "\\n"); }
function send(msg) {
	const s = JSON.stringify(msg);
	process.stdout.write("Content-Length: " + Buffer.byteLength(s, "utf8") + "\\r\\n\\r\\n" + s);
}
function handle(msg) {
	log(msg);
	if (msg.method === "textDocument/diagnostic" && mode === "crash-on-diagnostic") {
		fs.writeSync(2, "FATAL: simulated Roslyn crash\\n");
		process.exit(3);
	}
	if (msg.method === "initialize") {
		send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: caps } });
		return;
	}
	if (msg.method === "initialized" && mode === "progress") {
		send({ jsonrpc: "2.0", method: "$/progress", params: { token: "t1", value: { kind: "begin" } } });
		send({ jsonrpc: "2.0", method: "$/progress", params: { token: "t1", value: { kind: "end" } } });
		return;
	}
	if (msg.method === "solution/open" && mode === "ready-on-solution") {
		send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
		return;
	}
	if (msg.method === "textDocument/diagnostic") {
		if (msg.params && msg.params.previousResultId === "r1") {
			send({ jsonrpc: "2.0", id: msg.id, result: { kind: "unchanged", resultId: "r1" } });
			return;
		}
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				kind: "full",
				resultId: "r1",
				items: [
					{
						range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
						severity: 1,
						code: "CS0618",
						message: "pulled diagnostic",
					},
				],
			},
		});
		return;
	}
	if (msg.method === "exit") {
		process.exit(0);
	}
	if (msg.id !== undefined && msg.method !== undefined) {
		send({ jsonrpc: "2.0", id: msg.id, result: null });
	}
}
process.stdin.on("data", chunk => {
	buf = Buffer.concat([buf, chunk]);
	while (true) {
		const headerEnd = buf.indexOf("\\r\\n\\r\\n");
		if (headerEnd < 0) return;
		const match = /Content-Length: (\\d+)/.exec(buf.slice(0, headerEnd).toString());
		if (!match) { buf = buf.slice(headerEnd + 4); continue; }
		const length = Number(match[1]);
		if (buf.length < headerEnd + 4 + length) return;
		const body = buf.slice(headerEnd + 4, headerEnd + 4 + length).toString();
		buf = buf.slice(headerEnd + 4 + length);
		try { handle(JSON.parse(body)); } catch {}
	}
});
`;

interface FakeServerLogEntry {
	method?: string;
	params?: {
		capabilities?: { textDocument?: Record<string, unknown> };
		solution?: string;
		projects?: string[];
		previousResultId?: string;
		contentChanges?: {
			range?: { start: { line: number; character: number }; end: { line: number; character: number } };
			text: string;
		}[];
	};
}

let cwd: string;
let logPath: string;
let scriptPath: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lsp-lifecycle-"));
	logPath = path.join(cwd, "fake-server-log.jsonl");
	scriptPath = path.join(cwd, "fake-lsp-server.cjs");
	await Bun.write(scriptPath, FAKE_SERVER_SOURCE);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await shutdownClient(`bun:${cwd}`);
	await fs.rm(cwd, { recursive: true, force: true });
});

function serverConfig(caps: Record<string, unknown>, mode: string, extra: Partial<ServerConfig> = {}): ServerConfig {
	return {
		command: "bun",
		args: [scriptPath, logPath, JSON.stringify(caps), mode],
		fileTypes: [".cs"],
		rootMarkers: [],
		...extra,
	};
}

async function readLog(): Promise<FakeServerLogEntry[]> {
	try {
		const text = await Bun.file(logPath).text();
		return text
			.split("\n")
			.filter(Boolean)
			.map((line): FakeServerLogEntry => JSON.parse(line));
	} catch {
		return [];
	}
}

async function waitForLogMethod(method: string, timeoutMs = 5_000): Promise<FakeServerLogEntry[]> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const entries = await readLog();
		if (entries.some(entry => entry.method === method)) return entries;
		await Bun.sleep(25);
	}
	return readLog();
}

describe("client capability declarations", () => {
	it("declares callHierarchy, typeHierarchy and pull-diagnostic capabilities in initialize", async () => {
		await getOrCreateClient(serverConfig({}, "silent"), cwd);
		const entries = await waitForLogMethod("initialize");
		const init = entries.find(entry => entry.method === "initialize");
		expect(init).toBeDefined();
		const textDocument = init?.params?.capabilities?.textDocument ?? {};
		expect(textDocument.callHierarchy).toEqual({ dynamicRegistration: false });
		expect(textDocument.typeHierarchy).toEqual({ dynamicRegistration: false });
		expect(textDocument.diagnostic).toEqual({ dynamicRegistration: true, relatedDocumentSupport: false });
	});
});

describe("post-init notifications", () => {
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal interpolation token under test, not a template
	const SOLUTION_URI_TOKEN = "${SOLUTION_URI}";
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal interpolation token under test, not a template
	const PROJECT_URIS_TOKEN = "${PROJECT_URIS}";
	const POST_INIT: ServerConfig["postInitNotifications"] = [
		{ method: "solution/open", params: { solution: SOLUTION_URI_TOKEN } },
		{ method: "project/open", params: { projects: PROJECT_URIS_TOKEN } },
	];

	it("sends solution/open after initialized with the solution URI; skips project/open when a solution exists", async () => {
		await Bun.write(path.join(cwd, "App.sln"), "");
		await Bun.write(path.join(cwd, "App.csproj"), "<Project/>");
		await getOrCreateClient(serverConfig({}, "silent", { postInitNotifications: POST_INIT }), cwd);

		const entries = await waitForLogMethod("solution/open");
		const methods = entries.map(entry => entry.method);
		expect(methods.indexOf("solution/open")).toBeGreaterThan(methods.indexOf("initialized"));
		const solutionOpen = entries.find(entry => entry.method === "solution/open");
		expect(solutionOpen?.params?.solution).toBe(fileToUri(path.join(cwd, "App.sln")));
		expect(methods).not.toContain("project/open");
	});

	it("falls back to project/open with workspace csproj URIs when no solution exists", async () => {
		await Bun.write(path.join(cwd, "App.csproj"), "<Project/>");
		await Bun.write(path.join(cwd, "src", "Lib.csproj"), "<Project/>");
		await getOrCreateClient(serverConfig({}, "silent", { postInitNotifications: POST_INIT }), cwd);

		const entries = await waitForLogMethod("project/open");
		const projectOpen = entries.find(entry => entry.method === "project/open");
		expect(projectOpen?.params?.projects).toEqual([
			fileToUri(path.join(cwd, "App.csproj")),
			fileToUri(path.join(cwd, "src", "Lib.csproj")),
		]);
		expect(entries.map(entry => entry.method)).not.toContain("solution/open");
	});

	it("defers readiness to the configured readyNotification", async () => {
		await Bun.write(path.join(cwd, "App.sln"), "");
		const client = await getOrCreateClient(
			serverConfig({}, "ready-on-solution", {
				postInitNotifications: [{ method: "solution/open", params: { solution: SOLUTION_URI_TOKEN } }],
				readyNotification: "workspace/projectInitializationComplete",
			}),
			cwd,
		);
		const started = Date.now();
		await waitForProjectLoaded(client);
		// Resolved via the notification round-trip — far below the 30s cap.
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe("pull diagnostics", () => {
	it("feeds the shared store, caches resultId, and honors unchanged reports", async () => {
		const client = await getOrCreateClient(serverConfig({ diagnosticProvider: {} }, "silent"), cwd);
		const uri = fileToUri(path.join(cwd, "Widget.cs"));

		const first = await pullDocumentDiagnostics(client, uri);
		expect(first).toBe(true);
		expect(client.diagnostics.get(uri)?.diagnostics.map(d => d.message)).toEqual(["pulled diagnostic"]);
		expect(client.pullResultIds.get(uri)).toBe("r1");
		const versionAfterFirst = client.diagnosticsVersion;
		expect(versionAfterFirst).toBeGreaterThan(0);

		const second = await pullDocumentDiagnostics(client, uri);
		expect(second).toBe(true);
		// Server answered `unchanged` (previousResultId round-trip): set kept, freshness bumped.
		expect(client.diagnostics.get(uri)?.diagnostics.map(d => d.message)).toEqual(["pulled diagnostic"]);
		expect(client.diagnosticsVersion).toBeGreaterThan(versionAfterFirst);
		const entries = await readLog();
		const pulls = entries.filter(entry => entry.method === "textDocument/diagnostic");
		expect(pulls).toHaveLength(2);
		expect(pulls[1]?.params?.previousResultId).toBe("r1");
	});

	it("diagnostics action pulls eagerly from a pull-only server", async () => {
		await Bun.write(path.join(cwd, "Widget.cs"), "class Widget {}\n");
		const config = serverConfig({ diagnosticProvider: {} }, "progress");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { fake: config }, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["fake", config]]);
		vi.spyOn(lspClientModule, "getAllLspClients").mockReturnValue([]);

		const result = await new LspTool({ cwd, settings: Settings.isolated() } as ToolSession).execute("pull-only", {
			action: "diagnostics",
			file: "Widget.cs",
			timeout: 15,
		});
		const text = result.content
			.flatMap(block => (block.type === "text" && block.text ? [block.text] : []))
			.join("\n");
		expect(text).toContain("pulled diagnostic");
	});
});

describe("server selection priority", () => {
	it("prefers higher priority over insertion order, keeping linters last on ties", () => {
		const omnisharp: ServerConfig = { command: "omnisharp", fileTypes: [".cs"], rootMarkers: [] };
		const roslyn: ServerConfig = {
			command: "roslyn-language-server",
			fileTypes: [".cs"],
			rootMarkers: [],
			priority: 10,
		};
		const linter: ServerConfig = { command: "cs-lint", fileTypes: [".cs"], rootMarkers: [], isLinter: true };

		const prioritized = getServersForFile(
			{ servers: { omnisharp, linter, roslyn }, idleTimeoutMs: undefined },
			"/tmp/Program.cs",
		);
		expect(prioritized.map(([name]) => name)).toEqual(["roslyn", "omnisharp", "linter"]);

		const insertionOrder = getServersForFile(
			{ servers: { omnisharp, roslyn: { ...roslyn, priority: undefined } }, idleTimeoutMs: undefined },
			"/tmp/Program.cs",
		);
		expect(insertionOrder.map(([name]) => name)).toEqual(["omnisharp", "roslyn"]);
	});
});

describe("isolated scratch working directory", () => {
	it("spawnInScratchCwd runs the server outside the workspace and cleans up on shutdown", async () => {
		const client = await getOrCreateClient(serverConfig({}, "silent", { spawnInScratchCwd: true }), cwd);
		const scratch = client.scratchCwd;
		expect(scratch).toBeDefined();
		if (!scratch) return;

		// Distinct from the workspace and rooted under the shared scratch dir.
		expect(await fs.realpath(scratch)).not.toBe(await fs.realpath(cwd));
		expect((await fs.realpath(scratch)).startsWith(await fs.realpath(getLspScratchDir()))).toBe(true);

		// The server's real OS cwd was the scratch dir (its marker landed there);
		// the workspace root was never used as the process cwd.
		const recordedCwd = (await Bun.file(path.join(scratch, CWD_MARKER)).text()).trim();
		expect(await fs.realpath(recordedCwd)).toBe(await fs.realpath(scratch));
		expect(await Bun.file(path.join(cwd, CWD_MARKER)).exists()).toBe(false);

		await shutdownClient(`bun:${cwd}`);

		// `handleClientExit` schedules a fire-and-forget `fs.rm` with no exposed
		// promise or event to await, so this integration assertion must poll the
		// real filesystem for the removal — there is no deterministic signal to
		// drive with fake timers (same pattern as `waitForLogMethod` above).
		let removed = false;
		const deadline = Date.now() + 3_000;
		while (Date.now() < deadline) {
			try {
				await fs.access(scratch);
			} catch {
				removed = true;
				break;
			}
			await Bun.sleep(25);
		}
		expect(removed).toBe(true);
	});

	it("runs in the workspace root when spawnInScratchCwd is unset", async () => {
		const client = await getOrCreateClient(serverConfig({}, "silent"), cwd);
		expect(client.scratchCwd).toBeUndefined();
		const recordedCwd = (await Bun.file(path.join(cwd, CWD_MARKER)).text()).trim();
		expect(await fs.realpath(recordedCwd)).toBe(await fs.realpath(cwd));
	});
});

describe("crash diagnostics and backoff", () => {
	it("logs the stderr tail when a ready server crashes unexpectedly", async () => {
		const warnSpy = vi.spyOn(logger, "warn");
		const client = await getOrCreateClient(serverConfig({ diagnosticProvider: {} }, "crash-on-diagnostic"), cwd);
		await pullDocumentDiagnostics(client, fileToUri(path.join(cwd, "Widget.cs"))).catch(() => {});
		await client.proc.exited.catch(() => {});

		const crash = warnSpy.mock.calls.find(([msg]) => msg === "LSP server exited unexpectedly");
		expect(crash).toBeDefined();
		expect(String((crash?.[1] as { stderr?: string } | undefined)?.stderr)).toContain("simulated Roslyn crash");
	});

	it("treats an intentional shutdown as expected — no crash log, no backoff", async () => {
		const warnSpy = vi.spyOn(logger, "warn");
		await getOrCreateClient(serverConfig({}, "silent"), cwd);
		await shutdownClient(`bun:${cwd}`);

		expect(warnSpy.mock.calls.some(([msg]) => msg === "LSP server exited unexpectedly")).toBe(false);
		// A clean stop must not count as a crash — a fresh client spawns immediately.
		const revived = await getOrCreateClient(serverConfig({}, "silent"), cwd);
		expect(revived.status).toBe("ready");
	});

	it("fails fast once a ready server crash-loops instead of re-spawning it", async () => {
		const config = serverConfig({ diagnosticProvider: {} }, "crash-on-diagnostic");
		const uri = fileToUri(path.join(cwd, "Widget.cs"));

		// Drive three post-ready crashes for this workspace's server key.
		for (let i = 0; i < 3; i++) {
			const c = await getOrCreateClient(config, cwd);
			await pullDocumentDiagnostics(c, uri).catch(() => {});
			await c.proc.exited.catch(() => {});
		}

		// The fourth spawn is refused while those crashes sit inside the window.
		let backoffErr: unknown;
		try {
			await getOrCreateClient(config, cwd);
		} catch (err) {
			backoffErr = err;
		}
		expect(backoffErr).toBeInstanceOf(Error);
		expect((backoffErr as Error).message).toMatch(/crash-looping/);
	});
});

describe("document sync kind", () => {
	/** Two lines, no trailing newline: end position is line 1, character 10. */
	const FIRST = "class A {}\nclass B {}";
	const SECOND = "class A {}\nclass C {}\n";

	async function syncTwice(caps: Record<string, unknown>): Promise<FakeServerLogEntry | undefined> {
		const client = await getOrCreateClient(serverConfig(caps, "silent"), cwd);
		const file = path.join(cwd, "Widget.cs");
		await syncContent(client, file, FIRST);
		await syncContent(client, file, SECOND);
		const entries = await waitForLogMethod("textDocument/didChange");
		return entries.find(entry => entry.method === "textDocument/didChange");
	}

	it("sends a full-range edit to incremental-only servers", async () => {
		// Roslyn LS advertises change=2 and dereferences `range` unconditionally:
		// a rangeless entry kills the process with a NullReferenceException.
		const change = await syncTwice({ textDocumentSync: { openClose: true, change: 2 } });
		expect(change?.params?.contentChanges).toEqual([
			{ range: { start: { line: 0, character: 0 }, end: { line: 1, character: 10 } }, text: SECOND },
		]);
	});

	it("sends a rangeless replacement to full-sync servers", async () => {
		const change = await syncTwice({ textDocumentSync: 1 });
		expect(change?.params?.contentChanges).toEqual([{ text: SECOND }]);
	});
});
