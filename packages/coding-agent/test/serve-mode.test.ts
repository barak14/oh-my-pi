/**
 * Contract tests for `omp serve` (serve mode HTTP + WebSocket server).
 *
 * Contracts defended:
 * 1. Auth gate: `/api/*` rejects requests without the token and accepts them with it.
 * 2. Listing: `/api/projects` groups persisted sessions by cwd; `/api/sessions`
 *    returns wire-shaped infos (epoch-ms dates, no `allMessagesText`).
 * 3. Live lifecycle: create → WS attach (`ready`) → correlated RPC responses,
 *    frames broadcast to every subscriber, DELETE closes sockets and deregisters.
 * 4. Resume: creating a live session with `sessionPath` replays the persisted
 *    transcript through `get_messages`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ServeSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { isIdleForGc } from "@oh-my-pi/pi-coding-agent/modes/serve/live-sessions";
import { type ServeServerHandle, startServeServer } from "@oh-my-pi/pi-coding-agent/modes/serve/serve-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, removeSyncWithRetries, Snowflake, setAgentDir } from "@oh-my-pi/pi-utils";

const TOKEN = "serve-test-token";

interface WsProbe {
	ws: WebSocket;
	/** Wait for the next frame matching `predicate` (already-received frames included). */
	next(predicate: (frame: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
	closed: Promise<{ code: number }>;
}

function connectWs(baseUrl: string, liveId: string, token: string | null): Promise<WsProbe> {
	const wsUrl = new URL(`/api/live/${encodeURIComponent(liveId)}/ws`, baseUrl);
	wsUrl.protocol = "ws:";
	if (token) wsUrl.searchParams.set("token", token);
	const ws = new WebSocket(wsUrl.toString());

	const frames: Record<string, unknown>[] = [];
	const waiters: Array<{
		predicate: (frame: Record<string, unknown>) => boolean;
		resolve: (frame: Record<string, unknown>) => void;
	}> = [];
	ws.addEventListener("message", event => {
		if (typeof event.data !== "string") return;
		const frame: unknown = JSON.parse(event.data);
		if (!frame || typeof frame !== "object") return;
		const record: Record<string, unknown> = { ...frame };
		const index = waiters.findIndex(waiter => waiter.predicate(record));
		if (index !== -1) {
			const [waiter] = waiters.splice(index, 1);
			waiter.resolve(record);
			return;
		}
		frames.push(record);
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
	};

	const opened = Promise.withResolvers<WsProbe>();
	ws.addEventListener("open", () => opened.resolve(probe));
	ws.addEventListener("error", () => opened.reject(new Error("websocket connect failed")));
	return opened.promise;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object") throw new Error(`expected ${label} to be an object, got ${typeof value}`);
	const record: Record<string, unknown> = { ...value };
	return record;
}

function asArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`expected ${label} to be an array, got ${typeof value}`);
	return value;
}

function asString(value: unknown, label: string): string {
	if (typeof value !== "string") throw new Error(`expected ${label} to be a string, got ${typeof value}`);
	return value;
}

/**
 * Persist a minimal transcript (user + assistant message) for `cwd` under the
 * active sessions root and return its path. The assistant message matters:
 * SessionManager's lazy gate never writes a file for a session that produced
 * no assistant output.
 */
async function writeFixtureTranscript(cwd: string, marker: string): Promise<string> {
	const manager = SessionManager.create(cwd);
	manager.appendMessage({ role: "user", content: marker, timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `${marker} reply` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file || !fs.existsSync(file)) throw new Error("fixture transcript was not written");
	return file;
}

describe("serve mode", () => {
	let tempRoot: string;
	let projectA: string;
	let projectB: string;
	let originalAgentDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let handle: ServeServerHandle;
	let baseUrl: string;

	const api = (route: string, init?: RequestInit) =>
		fetch(`${baseUrl}${route}`, {
			...init,
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...init?.headers },
		});

	beforeAll(async () => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `omp-serve-test-${Snowflake.next()}-`));
		projectA = path.join(tempRoot, "project-a");
		projectB = path.join(tempRoot, "project-b");
		fs.mkdirSync(projectA, { recursive: true });
		fs.mkdirSync(projectB, { recursive: true });
		const agentDir = path.join(tempRoot, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		// The REST listing endpoints resolve the sessions root from the global
		// agent dir; point it into the temp tree so the suite never sees (or
		// touches) the real user's session history.
		originalAgentDir = getAgentDir();
		setAgentDir(agentDir);

		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);

		const factory: ServeSessionFactory = async cwd => {
			const result = await createAgentSession({
				cwd,
				agentDir,
				modelRegistry,
				settings: Settings.isolated(),
				disableExtensionDiscovery: true,
				skills: [],
				hasUI: true,
				enableMCP: false,
			});
			return { session: result.session, setToolUIContext: result.setToolUIContext, eventBus: result.eventBus };
		};

		handle = await startServeServer(factory, {
			port: 0,
			host: "127.0.0.1",
			token: TOKEN,
			listModels: () => [{ id: "fake-model", name: "Fake Model", provider: "fake-provider" } as Model],
		});
		baseUrl = `http://127.0.0.1:${handle.port}`;
	});

	afterAll(async () => {
		await handle.stop();
		authStorage.close();
		setAgentDir(originalAgentDir);
		removeSyncWithRetries(tempRoot);
	});

	it("rejects unauthenticated /api requests and accepts the token", async () => {
		const noToken = await fetch(`${baseUrl}/api/health`);
		expect(noToken.status).toBe(401);

		const wsRoute = await fetch(`${baseUrl}/api/live/nope/ws`);
		expect(wsRoute.status).toBe(401);

		const withToken = await api("/api/health");
		expect(withToken.status).toBe(200);
		const body = asRecord(await withToken.json(), "health body");
		expect(body.ok).toBe(true);
		expect(typeof body.version).toBe("string");
	});

	it("serves the wired model catalog on /api/models", async () => {
		const response = await api("/api/models");
		expect(response.status).toBe(200);
		const body = asRecord(await response.json(), "models body");
		const models = asArray(body.models, "models").map(entry => asRecord(entry, "model"));
		expect(models).toHaveLength(1);
		expect(models[0].id).toBe("fake-model");
		expect(models[0].name).toBe("Fake Model");
		expect(models[0].provider).toBe("fake-provider");
	});

	it("runs the live session lifecycle over REST + WebSocket", async () => {
		const created = await api("/api/live", { method: "POST", body: JSON.stringify({ cwd: projectB }) });
		expect(created.status).toBe(200);
		const live = asRecord(await created.json(), "live");
		const liveId = asString(live.id, "live.id");
		expect(live.cwd).toBe(projectB);

		const probeA = await connectWs(baseUrl, liveId, TOKEN);
		await probeA.next(frame => frame.type === "ready");

		// Correlated request/response over the RPC frame protocol.
		probeA.ws.send(JSON.stringify({ type: "get_state", id: "state-1" }));
		const response = await probeA.next(frame => frame.type === "response" && frame.id === "state-1");
		expect(response.success).toBe(true);
		expect(response.command).toBe("get_state");

		// Frames broadcast to every subscriber: a second socket sees the
		// response to a command issued on the first.
		const probeB = await connectWs(baseUrl, liveId, TOKEN);
		await probeB.next(frame => frame.type === "ready");
		probeA.ws.send(JSON.stringify({ type: "get_state", id: "state-2" }));
		const broadcast = await probeB.next(frame => frame.type === "response" && frame.id === "state-2");
		expect(broadcast.success).toBe(true);

		// Malformed JSON gets an error frame, not a dropped socket.
		probeA.ws.send("{not json");
		const parseError = await probeA.next(frame => frame.type === "response" && frame.success === false);
		expect(parseError.error).toBe("invalid JSON");

		const listed = asRecord(await (await api("/api/live")).json(), "live list");
		const liveEntry = asArray(listed.sessions, "sessions")
			.map(entry => asRecord(entry, "entry"))
			.find(entry => entry.id === liveId);
		expect(liveEntry).toBeDefined();
		expect(liveEntry?.streaming).toBe(false);

		// DELETE disposes the session, closes every subscriber socket, and deregisters.
		const deleted = await api(`/api/live/${encodeURIComponent(liveId)}`, { method: "DELETE" });
		expect(deleted.status).toBe(200);
		await Promise.all([probeA.closed, probeB.closed]);
		const relisted = asRecord(await (await api("/api/live")).json(), "live list");
		expect(asArray(relisted.sessions, "sessions").some(entry => asRecord(entry, "entry").id === liveId)).toBe(false);

		const deletedAgain = await api(`/api/live/${encodeURIComponent(liveId)}`, { method: "DELETE" });
		expect(deletedAgain.status).toBe(404);
	});

	it("lists persisted sessions grouped by project, without transcript bulk", async () => {
		await writeFixtureTranscript(projectA, "listing fixture message");

		const projects = asRecord(await (await api("/api/projects")).json(), "projects body");
		const projectEntry = asArray(projects.projects, "projects")
			.map(entry => asRecord(entry, "project"))
			.find(entry => entry.cwd === projectA);
		expect(projectEntry).toBeDefined();
		if (!projectEntry) throw new Error("unreachable");
		expect(projectEntry.sessionCount).toBeGreaterThanOrEqual(1);
		expect(typeof projectEntry.lastModified).toBe("number");

		const sessionsBody = asRecord(
			await (await api(`/api/sessions?cwd=${encodeURIComponent(projectA)}`)).json(),
			"sessions body",
		);
		const sessions = asArray(sessionsBody.sessions, "sessions").map(entry => asRecord(entry, "session info"));
		expect(sessions.length).toBeGreaterThanOrEqual(1);
		const fixture = sessions.find(info => info.firstMessage === "listing fixture message");
		expect(fixture).toBeDefined();
		for (const info of sessions) {
			expect(info).not.toHaveProperty("allMessagesText");
			expect(typeof info.modified).toBe("number");
			expect(typeof info.path).toBe("string");
			expect(info.cwd).toBe(projectA);
		}

		const badCwd = await api("/api/sessions?cwd=relative/path");
		expect(badCwd.status).toBe(400);
	});

	it("keeps session-store reads and project deletion working after the project dir is gone", async () => {
		// A project is just its sessions' shared cwd; the cwd itself may vanish
		// (deleted repo, ephemeral fork worktree) while transcripts remain.
		const ghost = path.join(tempRoot, "ghost-project");
		fs.mkdirSync(ghost, { recursive: true });
		await writeFixtureTranscript(ghost, "ghost fixture message");
		fs.rmSync(ghost, { recursive: true, force: true });

		// Listing history for the vanished dir is a metadata read: 200, not 400.
		const listed = await api(`/api/sessions?cwd=${encodeURIComponent(ghost)}`);
		expect(listed.status).toBe(200);
		const sessionsBody = asRecord(await listed.json(), "ghost sessions body");
		const sessions = asArray(sessionsBody.sessions, "sessions").map(entry => asRecord(entry, "session info"));
		expect(sessions.some(info => info.firstMessage === "ghost fixture message")).toBe(true);

		// Spawning a live session still requires a real directory.
		const spawned = await api("/api/live", { method: "POST", body: JSON.stringify({ cwd: ghost }) });
		expect(spawned.status).toBe(400);

		// The phantom project can be removed even though its dir no longer exists.
		const removed = await api(`/api/projects?cwd=${encodeURIComponent(ghost)}`, { method: "DELETE" });
		expect(removed.status).toBe(200);
		const projects = asRecord(await (await api("/api/projects")).json(), "projects after delete");
		expect(asArray(projects.projects, "projects").some(entry => asRecord(entry, "project").cwd === ghost)).toBe(
			false,
		);
	});

	it("resumes a persisted transcript via sessionPath and replays it through get_messages", async () => {
		const sessionPath = await writeFixtureTranscript(projectA, "resume fixture message");

		const resumed = await api("/api/live", {
			method: "POST",
			body: JSON.stringify({ cwd: projectA, sessionPath }),
		});
		expect(resumed.status).toBe(200);
		const resumedLive = asRecord(await resumed.json(), "resumed live");
		const resumedId = asString(resumedLive.id, "resumedLive.id");

		const probe = await connectWs(baseUrl, resumedId, TOKEN);
		await probe.next(frame => frame.type === "ready");
		probe.ws.send(JSON.stringify({ type: "get_messages", id: "messages-1" }));
		const response = await probe.next(frame => frame.type === "response" && frame.id === "messages-1");
		expect(response.success).toBe(true);
		const data = response.data;
		if (!data || typeof data !== "object" || !("messages" in data) || !Array.isArray(data.messages)) {
			throw new Error(`get_messages returned no messages array: ${JSON.stringify(response)}`);
		}
		const userMessage = data.messages.find(
			message =>
				message &&
				typeof message === "object" &&
				message.role === "user" &&
				message.content === "resume fixture message",
		);
		expect(userMessage).toBeDefined();
		const assistantMessage = data.messages.find(
			message => message && typeof message === "object" && message.role === "assistant",
		);
		expect(assistantMessage).toBeDefined();

		await api(`/api/live/${encodeURIComponent(resumedId)}`, { method: "DELETE" });

		// Unknown transcript path → 400 client error; nothing resumes into an empty session.
		const missing = await api("/api/live", {
			method: "POST",
			body: JSON.stringify({ cwd: projectA, sessionPath: path.join(projectA, "missing.jsonl") }),
		});
		expect(missing.status).toBe(400);
	});

	it("permanently deletes a persisted transcript and guards the path", async () => {
		const sessionPath = await writeFixtureTranscript(projectB, "delete fixture message");
		expect(fs.existsSync(sessionPath)).toBe(true);

		// A path outside the project's session dir is rejected and nothing is touched.
		const outside = await api(
			`/api/sessions?cwd=${encodeURIComponent(projectB)}&path=${encodeURIComponent(path.join(tempRoot, "evil.jsonl"))}`,
			{ method: "DELETE" },
		);
		expect(outside.status).toBe(400);
		expect(fs.existsSync(sessionPath)).toBe(true);

		// Missing path param → 400.
		const noPath = await api(`/api/sessions?cwd=${encodeURIComponent(projectB)}`, { method: "DELETE" });
		expect(noPath.status).toBe(400);

		// Deleting the real transcript removes it from disk and from the listing.
		const deleted = await api(
			`/api/sessions?cwd=${encodeURIComponent(projectB)}&path=${encodeURIComponent(sessionPath)}`,
			{ method: "DELETE" },
		);
		expect(deleted.status).toBe(200);
		expect(fs.existsSync(sessionPath)).toBe(false);

		const sessionsBody = asRecord(
			await (await api(`/api/sessions?cwd=${encodeURIComponent(projectB)}`)).json(),
			"sessions after delete",
		);
		const stillListed = asArray(sessionsBody.sessions, "sessions").some(
			entry => asRecord(entry, "session").path === sessionPath,
		);
		expect(stillListed).toBe(false);
	});

	it("permanently deletes an entire project and tears down its live sessions", async () => {
		const projectC = path.join(tempRoot, "project-c");
		fs.mkdirSync(projectC, { recursive: true });
		const first = await writeFixtureTranscript(projectC, "project delete one");
		const second = await writeFixtureTranscript(projectC, "project delete two");
		expect(fs.existsSync(first)).toBe(true);
		expect(fs.existsSync(second)).toBe(true);

		// A live session in the project must be closed by the project delete.
		const created = asRecord(
			await (await api("/api/live", { method: "POST", body: JSON.stringify({ cwd: projectC }) })).json(),
			"live",
		);
		const liveId = asString(created.id, "live.id");

		// A relative cwd is rejected and nothing is touched.
		const badCwd = await api("/api/projects?cwd=relative/path", { method: "DELETE" });
		expect(badCwd.status).toBe(400);
		expect(fs.existsSync(first)).toBe(true);

		// Deleting the project removes every transcript and deregisters the live session.
		const deleted = await api(`/api/projects?cwd=${encodeURIComponent(projectC)}`, { method: "DELETE" });
		expect(deleted.status).toBe(200);
		expect(fs.existsSync(first)).toBe(false);
		expect(fs.existsSync(second)).toBe(false);

		const liveList = asRecord(await (await api("/api/live")).json(), "live list");
		expect(asArray(liveList.sessions, "sessions").some(entry => asRecord(entry, "entry").id === liveId)).toBe(false);

		// With no sessions left, the project no longer appears in the listing.
		const projects = asRecord(await (await api("/api/projects")).json(), "projects body");
		expect(asArray(projects.projects, "projects").some(entry => asRecord(entry, "project").cwd === projectC)).toBe(
			false,
		);
	});

	it("GC reclaims a subscriber-less session but spares a subscribed one", async () => {
		// Unsubscribed session → swept once idle.
		const orphan = asRecord(
			await (await api("/api/live", { method: "POST", body: JSON.stringify({ cwd: projectA }) })).json(),
			"orphan",
		);
		const orphanId = asString(orphan.id, "orphan.id");
		expect(handle.registry.has(orphanId)).toBe(true);
		expect(await handle.registry.sweepIdle(0)).toContain(orphanId);
		expect(handle.registry.has(orphanId)).toBe(false);

		// Subscribed session → spared while a socket is attached.
		const kept = asRecord(
			await (await api("/api/live", { method: "POST", body: JSON.stringify({ cwd: projectA }) })).json(),
			"kept",
		);
		const keptId = asString(kept.id, "kept.id");
		const probe = await connectWs(baseUrl, keptId, TOKEN);
		await probe.next(frame => frame.type === "ready");
		try {
			expect(await handle.registry.sweepIdle(0)).not.toContain(keptId);
			expect(handle.registry.has(keptId)).toBe(true);
		} finally {
			probe.ws.close();
			await handle.registry.close(keptId);
		}
	});

	it("isIdleForGc gates on subscribers, turn state, and the grace window", () => {
		const now = 1_000_000;
		expect(isIdleForGc({ idleSince: now - 5000, streaming: false }, 1000, now)).toBe(true);
		expect(isIdleForGc({ idleSince: now - 1000, streaming: false }, 1000, now)).toBe(true);
		expect(isIdleForGc({ idleSince: now - 500, streaming: false }, 1000, now)).toBe(false);
		expect(isIdleForGc({ idleSince: null, streaming: false }, 1000, now)).toBe(false);
		expect(isIdleForGc({ idleSince: now - 5000, streaming: true }, 1000, now)).toBe(false);
	});
});
