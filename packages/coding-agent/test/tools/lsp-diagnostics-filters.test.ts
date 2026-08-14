import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { filterDiagnostics, LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { Diagnostic, LspClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const DIAGNOSTICS: Diagnostic[] = [
	{
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
		severity: 1,
		code: "CS0618",
		message: "obsolete error",
		tags: [2],
	},
	{
		range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
		severity: 2,
		code: "IDE0051",
		message: "unused warning",
	},
	{
		range: { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } },
		severity: 3,
		code: 1234,
		message: "numeric info",
	},
	{
		range: { start: { line: 3, character: 0 }, end: { line: 3, character: 4 } },
		severity: 4,
		code: "IDE0052",
		message: "unused hint",
		tags: [1, 2],
	},
];

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lsp-diagnostic-filters-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(cwd, { recursive: true, force: true });
});

function createClient(server: ServerConfig): LspClient {
	return {
		name: server.command,
		cwd,
		config: server,
		proc: { stdin: { write() {}, flush: async () => {} } } as unknown as LspClient["proc"],
		requestId: 0,
		diagnostics: new Map(),
		diagnosticsVersion: 0,
		diagnosticsEpoch: 0,
		hasReceivedPushDiagnostics: true,
		pullResultIds: new Map(),
		openFiles: new Map(),
		pendingRequests: new Map(),
		messageBuffer: new Uint8Array(),
		isReading: false,
		status: "ready",
		lastActivity: Date.now(),
		writeQueue: Promise.resolve(),
		activeProgressTokens: new Set(),
		projectLoaded: Promise.resolve(),
		resolveProjectLoaded: () => {},
	};
}

async function writeSource(relativePath: string): Promise<void> {
	const absolutePath = path.join(cwd, relativePath);
	await fs.mkdir(path.dirname(absolutePath), { recursive: true });
	await Bun.write(absolutePath, "class Widget {}\n");
}

function installFileDiagnostics(diagnosticsForFile: (file: string) => Diagnostic[]): LspClient {
	const server: ServerConfig = { command: `fake-csharp-${cwd}`, fileTypes: ["cs"], rootMarkers: [] };
	const client = createClient(server);
	vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { csharp: server }, idleTimeoutMs: undefined });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["csharp", server]]);
	vi.spyOn(lspClientModule, "getAllLspClients").mockReturnValue([]);
	vi.spyOn(lspClientModule, "getOrCreateClient").mockResolvedValue(client);
	vi.spyOn(lspClientModule, "waitForProjectLoaded").mockResolvedValue();
	vi.spyOn(lspClientModule, "refreshFile").mockImplementation(async (mockClient, file) => {
		const uri = fileToUri(file);
		mockClient.openFiles.set(uri, { version: 1, languageId: "csharp" });
		mockClient.diagnosticsVersion += 1;
		mockClient.diagnostics.set(uri, { diagnostics: diagnosticsForFile(file), version: 1, epoch: 0 });
	});
	return client;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(block => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

describe("filterDiagnostics", () => {
	it("treats severity as a minimum threshold", () => {
		expect(filterDiagnostics(DIAGNOSTICS, { severity: "warning" }).map(diagnostic => diagnostic.message)).toEqual([
			"obsolete error",
			"unused warning",
		]);
	});

	it("matches comma-separated exact and prefix-glob codes", () => {
		expect(filterDiagnostics(DIAGNOSTICS, { code: "CS0618, IDE005*" }).map(diagnostic => diagnostic.code)).toEqual([
			"CS0618",
			"IDE0051",
			"IDE0052",
		]);
		expect(filterDiagnostics(DIAGNOSTICS, { code: "1234" }).map(diagnostic => diagnostic.message)).toEqual([
			"numeric info",
		]);
	});

	it("keeps only diagnostics tagged Deprecated when requested", () => {
		expect(filterDiagnostics(DIAGNOSTICS, { deprecated: true }).map(diagnostic => diagnostic.message)).toEqual([
			"obsolete error",
			"unused hint",
		]);
	});
});

describe("diagnostics action filters", () => {
	it("applies severity filtering to a single-file scope", async () => {
		await writeSource("Widget.cs");
		installFileDiagnostics(() => DIAGNOSTICS);

		const result = await new LspTool({ cwd, settings: Settings.isolated() } as ToolSession).execute("file-filter", {
			action: "diagnostics",
			file: "Widget.cs",
			severity: "error",
			timeout: 2,
		});
		const text = textOf(result);

		expect(text).toContain("obsolete error");
		expect(text).not.toContain("unused warning");
		expect(text).not.toContain("numeric info");
	});

	it("applies exact and prefix code filtering in a glob scope", async () => {
		await writeSource("src/Widget.cs");
		installFileDiagnostics(() => DIAGNOSTICS);

		const result = await new LspTool({ cwd, settings: Settings.isolated() } as ToolSession).execute("glob-filter", {
			action: "diagnostics",
			file: "src/*.cs",
			code: "CS0618,IDE005*",
			timeout: 2,
		});
		const text = textOf(result);

		expect(text).toContain("obsolete error");
		expect(text).toContain("unused warning");
		expect(text).toContain("unused hint");
		expect(text).not.toContain("numeric info");
	});

	it("applies the deprecated-tag filter to workspace pull diagnostics", async () => {
		const server: ServerConfig = { command: `fake-workspace-${cwd}`, fileTypes: ["cs"], rootMarkers: [] };
		const client = createClient(server);
		client.serverCapabilities = { diagnosticProvider: { workspaceDiagnostics: true } };
		const uri = fileToUri(path.join(cwd, "WorkspaceWidget.cs"));
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { csharp: server }, idleTimeoutMs: undefined });
		vi.spyOn(lspClientModule, "getAllLspClients").mockReturnValue([client]);
		vi.spyOn(lspClientModule, "pullWorkspaceDiagnostics").mockImplementation(async mockClient => {
			mockClient.diagnostics.set(uri, { diagnostics: DIAGNOSTICS, version: null, epoch: 0 });
			return [uri];
		});

		const result = await new LspTool({ cwd, settings: Settings.isolated() } as ToolSession).execute(
			"workspace-filter",
			{
				action: "diagnostics",
				file: "*",
				deprecated: true,
				timeout: 2,
			},
		);
		const text = textOf(result);

		expect(text).toContain("obsolete error");
		expect(text).toContain("unused hint");
		expect(text).not.toContain("unused warning");
		expect(text).not.toContain("numeric info");
	});
});
