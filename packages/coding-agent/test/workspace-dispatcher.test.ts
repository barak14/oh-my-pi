import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ServeSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { type ServeServerHandle, startServeServer } from "@oh-my-pi/pi-coding-agent/modes/serve/serve-mode";
import { WorkspaceMetaStore, workspaceMetaPath } from "@oh-my-pi/pi-coding-agent/modes/serve/workspace/meta";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";

const TOKEN = "workspace-test-token";

interface WsProbe {
	ws: WebSocket;
	next(predicate: (frame: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
	nextBinary(predicate: (frame: Uint8Array) => boolean, timeoutMs?: number): Promise<Uint8Array>;
	closed: Promise<{ code: number }>;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object") throw new Error(`expected ${label} to be an object, got ${typeof value}`);
	return { ...value };
}

function asArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`expected ${label} to be an array, got ${typeof value}`);
	return value;
}

function connectWorkspaceWs(baseUrl: string, token: string | null): Promise<WsProbe> {
	const wsUrl = new URL("/api/workspace/ws", baseUrl);
	wsUrl.protocol = "ws:";
	if (token) wsUrl.searchParams.set("token", token);
	const ws = new WebSocket(wsUrl.toString());
	ws.binaryType = "arraybuffer";
	const frames: Record<string, unknown>[] = [];
	const waiters: Array<{
		predicate: (frame: Record<string, unknown>) => boolean;
		resolve: (frame: Record<string, unknown>) => void;
	}> = [];
	const binaryFrames: Uint8Array[] = [];
	const binaryWaiters: Array<{
		predicate: (frame: Uint8Array) => boolean;
		resolve: (frame: Uint8Array) => void;
	}> = [];
	ws.addEventListener("message", event => {
		if (typeof event.data === "string") {
			const parsed: unknown = JSON.parse(event.data);
			if (!parsed || typeof parsed !== "object") return;
			const frame = { ...parsed };
			const index = waiters.findIndex(waiter => waiter.predicate(frame));
			if (index !== -1) {
				const [waiter] = waiters.splice(index, 1);
				waiter.resolve(frame);
				return;
			}
			frames.push(frame);
			return;
		}
		let frame: Uint8Array;
		if (event.data instanceof ArrayBuffer) frame = new Uint8Array(event.data);
		else if (ArrayBuffer.isView(event.data)) {
			frame = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
		} else return;
		const index = binaryWaiters.findIndex(waiter => waiter.predicate(frame));
		if (index !== -1) {
			const [waiter] = binaryWaiters.splice(index, 1);
			waiter.resolve(frame);
			return;
		}
		binaryFrames.push(frame);
	});
	const closed = Promise.withResolvers<{ code: number }>();
	ws.addEventListener("close", event => closed.resolve({ code: event.code }));
	const probe: WsProbe = {
		ws,
		closed: closed.promise,
		next(predicate, timeoutMs = 10_000) {
			const buffered = frames.findIndex(predicate);
			if (buffered !== -1) {
				const [frame] = frames.splice(buffered, 1);
				return Promise.resolve(frame);
			}
			const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
			const waiter = { predicate, resolve };
			waiters.push(waiter);
			const timer = setTimeout(() => {
				const index = waiters.indexOf(waiter);
				if (index !== -1) waiters.splice(index, 1);
				reject(new Error("timed out waiting for frame"));
			}, timeoutMs);
			return promise.finally(() => clearTimeout(timer));
		},
		nextBinary(predicate, timeoutMs = 10_000) {
			const buffered = binaryFrames.findIndex(predicate);
			if (buffered !== -1) {
				const [frame] = binaryFrames.splice(buffered, 1);
				return Promise.resolve(frame);
			}
			const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
			const waiter = { predicate, resolve };
			binaryWaiters.push(waiter);
			const timer = setTimeout(() => {
				const index = binaryWaiters.indexOf(waiter);
				if (index !== -1) binaryWaiters.splice(index, 1);
				reject(new Error("timed out waiting for binary frame"));
			}, timeoutMs);
			return promise.finally(() => clearTimeout(timer));
		},
	};
	const opened = Promise.withResolvers<WsProbe>();
	ws.addEventListener("open", () => opened.resolve(probe));
	ws.addEventListener("error", () => opened.reject(new Error("workspace websocket connect failed")));
	return opened.promise;
}

let requestCounter = 0;
async function rpc(
	probe: WsProbe,
	type: string,
	params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
	const requestId = `workspace-${++requestCounter}`;
	probe.ws.send(JSON.stringify({ type, requestId, ...params }));
	const responseType = `${type.slice(0, -".request".length)}.response`;
	const frame = await probe.next(candidate => {
		if (candidate.type !== responseType) return false;
		const payload = asRecord(candidate.payload, "response payload");
		return payload.requestId === requestId;
	});
	return asRecord(frame.payload, "response payload");
}

function runGit(repo: string, args: string[]): void {
	execFileSync("git", args, {
		cwd: repo,
		stdio: "ignore",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		},
	});
}

async function createGitRepo(root: string): Promise<void> {
	runGit(root, ["init", "-q", "-b", "main"]);
	runGit(root, ["config", "user.name", "t"]);
	runGit(root, ["config", "user.email", "t@t"]);
	await fs.writeFile(path.join(root, "tracked.txt"), "needle tracked\n");
	runGit(root, ["add", "-A"]);
	runGit(root, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
}

describe("workspace websocket dispatcher", () => {
	let tempRoot: string;
	let project: string;
	let agentDir: string;
	let originalAgentDir: string;
	let handle: ServeServerHandle;
	let baseUrl: string;

	beforeEach(async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-dispatcher-"));
		project = path.join(tempRoot, "project");
		agentDir = path.join(tempRoot, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		originalAgentDir = getAgentDir();
		setAgentDir(agentDir);
		const factory: ServeSessionFactory = async () => {
			throw new Error("workspace tests do not create live sessions");
		};
		handle = await startServeServer(factory, { port: 0, host: "127.0.0.1", token: TOKEN });
		baseUrl = `http://127.0.0.1:${handle.port}`;
	});

	afterEach(async () => {
		await handle.stop();
		setAgentDir(originalAgentDir);
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it("handles hello, fs, git status, and search frames over a real websocket", async () => {
		await createGitRepo(project);
		await fs.writeFile(path.join(project, "note.txt"), "needle one\nsecond line\n");
		const probe = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const hello = await rpc(probe, "workspace.hello.request", { clientName: "test", clientVersion: "1" });
			expect(hello.error).toBeNull();
			expect(hello.features).toEqual([
				"fs",
				"fs_mutate",
				"git",
				"search",
				"git_graph",
				"git_staging",
				"git_apply_patch",
				"git_file_log",
				"git_blame",
				"meta",
				"pty",
				"pty_attach",
				"tasks",
				"commands",
				"lsp",
				"settings",
				"git_config",
			]);
			expect(typeof hello.serverVersion).toBe("string");

			const listed = await rpc(probe, "workspace.fs.list.request", { root: project, path: "", showHidden: true });
			const entries = asArray(listed.entries, "fs.list entries");
			expect(entries.some(entry => asRecord(entry, "entry").name === "note.txt")).toBe(true);

			const read = await rpc(probe, "workspace.fs.read.request", { root: project, path: "note.txt" });
			expect(read.content).toBe("needle one\nsecond line\n");
			expect(typeof read.mtime).toBe("number");

			const conflict = await rpc(probe, "workspace.fs.write.request", {
				root: project,
				path: "note.txt",
				content: "new content\n",
				ifMtime: 0,
			});
			expect(conflict.errorCode).toBe("mtime_conflict");
			expect(typeof conflict.mtime).toBe("number");
			expect(conflict.content).toBe("needle one\nsecond line\n");

			const status = await rpc(probe, "workspace.git.status.request", { root: project });
			expect(status.isRepo).toBe(true);
			expect(status.branch).toBe("main");

			const search = await rpc(probe, "workspace.search.grep.request", { root: project, query: "needle" });
			expect(search.totalMatches).toBe(2);
			expect(
				asArray(search.matches, "search matches").some(match => asRecord(match, "match").path === "note.txt"),
			).toBe(true);
		} finally {
			probe.ws.close();
		}
	});

	it("lists gitignored and vendor entries only when showIgnored is set", async () => {
		await createGitRepo(project);
		await fs.writeFile(path.join(project, ".gitignore"), "secret.txt\n");
		await fs.writeFile(path.join(project, "secret.txt"), "ignored by git\n");
		await fs.mkdir(path.join(project, "node_modules", "left-pad"), { recursive: true });
		await fs.writeFile(path.join(project, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
		const probe = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const names = async (showIgnored?: boolean) => {
				const listed = await rpc(probe, "workspace.fs.list.request", {
					root: project,
					path: "",
					showHidden: true,
					...(showIgnored === undefined ? {} : { showIgnored }),
				});
				return asArray(listed.entries, "fs.list entries").map(entry => asRecord(entry, "entry").name);
			};

			const shown = await names();
			expect(shown).not.toContain("node_modules");
			expect(shown).not.toContain("secret.txt");

			const all = await names(true);
			expect(all).toContain("node_modules");
			expect(all).toContain("secret.txt");
			// `.git` is pruned on both paths — showIgnored opens vendor trees, not repo internals.
			expect(shown).not.toContain(".git");
			expect(all).not.toContain(".git");

			const inside = await rpc(probe, "workspace.fs.list.request", {
				root: project,
				path: "node_modules/left-pad",
				showHidden: true,
				showIgnored: true,
			});
			expect(asArray(inside.entries, "nested entries").map(entry => asRecord(entry, "entry").name)).toEqual([
				"index.js",
			]);
		} finally {
			probe.ws.close();
		}
	});

	it("routes LSP frames without requiring a language server", async () => {
		await fs.writeFile(path.join(project, "document.xyz"), "no matching server\n");
		const probe = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const synced = await rpc(probe, "workspace.lsp.sync.request", {
				root: project,
				path: "document.xyz",
			});
			expect(synced.error).toBeNull();
			expect(synced.servers).toEqual([]);

			const diagnostics = await rpc(probe, "workspace.lsp.diagnostics.request", {
				root: project,
				path: "document.xyz",
			});
			expect(diagnostics.error).toBeNull();
			expect(diagnostics.diagnostics).toEqual([]);

			const disallowed = await rpc(probe, "workspace.lsp.rpc.request", {
				root: project,
				path: "document.xyz",
				method: "workspace/executeCommand",
				params: {},
			});
			expect(disallowed.errorCode).toBe("invalid_request");
			// Error frames carry only { requestId, error, errorCode } — no result-shape defaults.
			expect(disallowed.results).toBeUndefined();

			const notification = await rpc(probe, "workspace.lsp.rpc.request", {
				root: project,
				path: "document.xyz",
				method: "textDocument/didChange",
				params: {},
			});
			expect(notification.errorCode).toBe("invalid_request");
			expect(notification.results).toBeUndefined();

			const escaped = await rpc(probe, "workspace.lsp.sync.request", {
				root: project,
				path: "../outside",
			});
			expect(escaped.errorCode).toBe("path_escape");
			expect(escaped.servers).toBeUndefined();
		} finally {
			probe.ws.close();
		}
	});

	it("round-trips meta updates, broadcasts changes, and persists under the agent dir", async () => {
		const first = await connectWorkspaceWs(baseUrl, TOKEN);
		const second = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const sessionPath = path.join(agentDir, "sessions", "session.jsonl");
			const update = await rpc(first, "workspace.meta.update.request", {
				root: project,
				sessionPath,
				patch: { archived: true, pinned: true, lastReadAt: 1234 },
			});
			expect(update.error).toBeNull();
			expect(update.entry).toEqual({ archived: true, pinned: true, lastReadAt: 1234, lastReadCount: null });

			const changed = await second.next(frame => frame.type === "workspace.meta.changed.event");
			expect(changed.root).toBe(path.resolve(project));
			expect(changed.sessionPath).toBe(sessionPath);
			expect(changed.entry).toEqual({ archived: true, pinned: true, lastReadAt: 1234, lastReadCount: null });

			const listed = await rpc(second, "workspace.meta.list.request", { root: project });
			expect(asRecord(listed.entries, "meta entries")[sessionPath]).toEqual({
				archived: true,
				pinned: true,
				lastReadAt: 1234,
				lastReadCount: null,
			});

			const reopened = new WorkspaceMetaStore(workspaceMetaPath(agentDir));
			expect(await reopened.list(project)).toEqual({
				[sessionPath]: { archived: true, pinned: true, lastReadAt: 1234, lastReadCount: null },
			});
		} finally {
			first.ws.close();
			second.ws.close();
		}
	});

	it("subscribes to file watches and closes the subscription when the socket closes", async () => {
		const probe = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const subscribed = await rpc(probe, "workspace.fs.watch.subscribe.request", { root: project });
			const subscriptionId = subscribed.subscriptionId;
			expect(typeof subscriptionId).toBe("string");
			// Parcel's native subscription is armed asynchronously; this integration
			// test must wait for the real OS watcher rather than fake timers.
			await Bun.sleep(250);

			await fs.writeFile(path.join(project, "watched.txt"), "hello\n");
			const event = await probe.next(
				frame => frame.type === "workspace.fs.watch.event" && frame.path === "watched.txt",
			);
			expect(event.subscriptionId).toBe(subscriptionId);
			expect(event.root).toBe(path.resolve(project));
			const kind = event.kind;
			if (typeof kind !== "string") throw new Error(`expected watch kind to be a string, got ${typeof kind}`);
			expect(["create", "update"]).toContain(kind);

			probe.ws.close();
			await probe.closed;
			await fs.writeFile(path.join(project, "after-close.txt"), "closed\n");
		} finally {
			probe.ws.close();
		}
	});

	it("streams PTY input and output, reports exit, and releases the slot", async () => {
		const probe = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const spawned = await rpc(probe, "workspace.pty.spawn.request", {
				root: project,
				cols: 80,
				rows: 24,
				command: "sh",
				args: ["-c", "cat"],
			});
			expect(spawned.error).toBeNull();
			expect(typeof spawned.ptyId).toBe("string");
			expect(spawned.slot).toBe(0);

			const marker = `pty-echo-${crypto.randomUUID()}`;
			const payload = new TextEncoder().encode(`${marker}\n`);
			const input = new Uint8Array(payload.length + 2);
			input[0] = 0x02;
			input[1] = spawned.slot as number;
			input.set(payload, 2);
			probe.ws.send(input);

			const decoder = new TextDecoder();
			let output = "";
			while (!output.includes(marker)) {
				const frame = await probe.nextBinary(
					candidate => candidate.length >= 2 && candidate[0] === 0x01 && candidate[1] === spawned.slot,
				);
				output += decoder.decode(frame.subarray(2), { stream: true });
			}
			expect(output).toContain(marker);

			const exited = probe.next(frame => frame.type === "workspace.pty.exit.event" && frame.ptyId === spawned.ptyId);
			const killed = await rpc(probe, "workspace.pty.kill.request", { ptyId: spawned.ptyId });
			expect(killed.error).toBeNull();
			const exit = await exited;
			expect(exit.slot).toBe(0);
			expect(exit.exitCode === null || typeof exit.exitCode === "number").toBe(true);

			const respawned = await rpc(probe, "workspace.pty.spawn.request", {
				root: project,
				cols: 80,
				rows: 24,
				command: "sh",
				args: ["-c", "cat"],
			});
			expect(respawned.slot).toBe(0);
			await rpc(probe, "workspace.pty.kill.request", { ptyId: respawned.ptyId });
		} finally {
			probe.ws.close();
		}
	});

	it("kills socket-owned PTYs on close without destabilizing later connections", async () => {
		const first = await connectWorkspaceWs(baseUrl, TOKEN);
		const spawned = await rpc(first, "workspace.pty.spawn.request", {
			root: project,
			cols: 80,
			rows: 24,
			command: "sh",
			args: ["-c", "cat"],
		});
		expect(spawned.error).toBeNull();
		first.ws.close();
		await first.closed;

		const second = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const later = await rpc(second, "workspace.pty.spawn.request", {
				root: project,
				cols: 80,
				rows: 24,
				command: "sh",
				args: ["-c", "cat"],
			});
			expect(later.error).toBeNull();
			await rpc(second, "workspace.pty.kill.request", { ptyId: later.ptyId });
		} finally {
			second.ws.close();
		}
	});

	it("lists JSONC workspace tasks, user tasks, and per-entry errors", async () => {
		await fs.mkdir(path.join(project, ".vscode"), { recursive: true });
		await fs.writeFile(
			path.join(project, ".vscode", "tasks.json"),
			`{
				// comments and trailing commas are valid in VS Code task files
				"tasks": [
					{
						"type": "shell",
						"label": "workspace build",
						"command": "echo // kept",
						"args": ["one",],
						"group": {"kind": "build"},
					},
					{"type": "npm", "label": "unsupported", "command": "npm test"},
					{"type": "process", "label": "missing command"},
				],
			}`,
		);
		await fs.writeFile(
			path.join(agentDir, "tasks.json"),
			JSON.stringify({
				tasks: [
					{
						type: "process",
						label: "user test",
						command: "bun",
						args: ["test"],
						env: { CI: "1" },
						group: "test",
					},
				],
			}),
		);

		const probe = await connectWorkspaceWs(baseUrl, TOKEN);
		try {
			const listed = await rpc(probe, "workspace.tasks.list.request", { root: project });
			expect(listed.error).toBeNull();
			expect(listed.tasks).toEqual([
				{
					type: "shell",
					label: "workspace build",
					command: "echo // kept",
					args: ["one"],
					group: "build",
					source: "workspace",
				},
				{
					type: "process",
					label: "user test",
					command: "bun",
					args: ["test"],
					env: { CI: "1" },
					group: "test",
					source: "user",
				},
			]);
			const errors = asArray(listed.errors, "task errors");
			expect(errors).toHaveLength(2);
			expect(errors[0]).toContain('workspace task #2: unsupported type "npm"');
			expect(errors[1]).toContain("workspace task #3: missing command");

			await fs.writeFile(path.join(project, ".vscode", "tasks.json"), "{not json");
			const malformed = await rpc(probe, "workspace.tasks.list.request", { root: project });
			expect(malformed.error).toBeNull();
			expect(malformed.tasks).toEqual([
				{
					type: "process",
					label: "user test",
					command: "bun",
					args: ["test"],
					env: { CI: "1" },
					group: "test",
					source: "user",
				},
			]);
			const malformedErrors = asArray(malformed.errors, "malformed task errors");
			expect(malformedErrors).toHaveLength(1);
			expect(malformedErrors[0]).toContain("workspace tasks.json:");
		} finally {
			probe.ws.close();
		}
	});
});
