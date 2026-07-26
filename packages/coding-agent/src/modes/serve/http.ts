/**
 * REST API for `omp serve`.
 *
 * Everything conversational flows over the per-session WebSocket (RPC
 * frames); REST covers only what frames can't: project/session listing and
 * live-session lifecycle.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getBehaviorDashboardStats,
	getCostDashboardStats,
	getDashboardStats,
	getGainDashboardStats,
	getModelDashboardStats,
	getRecentErrors,
	getRecentRequests,
	getToolDashboardStats,
	syncAllSessions,
} from "@oh-my-pi/omp-stats";
import type { Model, UsageReport } from "@oh-my-pi/pi-ai";
import { isEnoent, isRecord, VERSION } from "@oh-my-pi/pi-utils";
import type { SessionInfo, SessionStatus } from "../../session/session-listing";
import { SessionManager } from "../../session/session-manager";
import { FileSessionStorage } from "../../session/session-storage";
import type { LiveSessionRegistry } from "./live-sessions";

export interface ServeApiContext {
	registry: LiveSessionRegistry;
	/**
	 * Aggregate per-credential usage/quota fetch (5h/7d windows etc.), wired
	 * from the serve entrypoint's AuthStorage. Absent in tests → `/api/usage`
	 * returns an empty report list rather than erroring.
	 */
	fetchUsageReports?: (signal?: AbortSignal) => Promise<UsageReport[] | null>;
	/**
	 * Global model catalog (same shape the per-session `get_available_models`
	 * RPC advertises), for clients that need a model list before any live
	 * session exists. Absent in tests → `/api/models` returns an empty list.
	 */
	listModels?: () => Model[];
}

/**
 * Incremental stats sync is cheap after the first pass but not free; bound it
 * to at most once per this window across all `/api/stats*` requests.
 */
const STATS_SYNC_MIN_INTERVAL_MS = 60_000;
let lastStatsSyncAt = 0;
let statsSyncInflight: Promise<unknown> | null = null;

/** Sync session logs into the stats DB, coalescing concurrent callers. */
async function ensureStatsSynced(): Promise<void> {
	if (statsSyncInflight) {
		await statsSyncInflight;
		return;
	}
	if (Date.now() - lastStatsSyncAt < STATS_SYNC_MIN_INTERVAL_MS) return;
	statsSyncInflight = syncAllSessions()
		.then(() => {
			lastStatsSyncAt = Date.now();
		})
		.finally(() => {
			statsSyncInflight = null;
		});
	await statsSyncInflight;
}

/** {@link SessionInfo} minus the bulky `allMessagesText`, dates as epoch ms. */
export interface WireSessionInfo {
	path: string;
	id: string;
	cwd: string;
	title?: string;
	parentSessionPath?: string;
	created: number;
	modified: number;
	messageCount: number;
	size: number;
	firstMessage: string;
	status?: SessionStatus;
}

export interface WireProjectInfo {
	cwd: string;
	sessionCount: number;
	lastModified: number;
}

function toWireSessionInfo(info: SessionInfo): WireSessionInfo {
	return {
		path: info.path,
		id: info.id,
		cwd: info.cwd,
		title: info.title,
		parentSessionPath: info.parentSessionPath,
		created: info.created.getTime(),
		modified: info.modified.getTime(),
		messageCount: info.messageCount,
		size: info.size,
		firstMessage: info.firstMessage,
		status: info.status,
	};
}

/**
 * Validate the shape of a project cwd without requiring it to exist on disk.
 * Reads and deletes over the session store must keep working after the
 * project directory itself is gone (deleted repo, ephemeral fork worktree).
 */
function validateProjectPath(cwd: unknown): string | Response {
	if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
		return Response.json({ error: "cwd must be an absolute path" }, { status: 400 });
	}
	return cwd;
}

/** Validate a project cwd that must be an existing directory (opening projects, spawning sessions). */
async function validateProjectDir(cwd: unknown): Promise<string | Response> {
	const validated = validateProjectPath(cwd);
	if (validated instanceof Response) return validated;
	try {
		const stat = await fs.stat(validated);
		if (!stat.isDirectory()) {
			return Response.json({ error: `not a directory: ${validated}` }, { status: 400 });
		}
	} catch {
		return Response.json({ error: `directory not found: ${validated}` }, { status: 400 });
	}
	return validated;
}

async function readJsonBody(req: Request): Promise<Record<string, unknown> | Response> {
	try {
		const body: unknown = await req.json();
		if (!isRecord(body)) {
			return Response.json({ error: "request body must be a JSON object" }, { status: 400 });
		}
		return body;
	} catch {
		return Response.json({ error: "invalid JSON body" }, { status: 400 });
	}
}

async function listProjects(registry: LiveSessionRegistry): Promise<WireProjectInfo[]> {
	const sessions = await SessionManager.listAll();
	const byCwd = new Map<string, WireProjectInfo>();
	for (const info of sessions) {
		if (!info.cwd) continue;
		const modified = info.modified.getTime();
		const existing = byCwd.get(info.cwd);
		if (existing) {
			existing.sessionCount += 1;
			existing.lastModified = Math.max(existing.lastModified, modified);
		} else {
			byCwd.set(info.cwd, { cwd: info.cwd, sessionCount: 1, lastModified: modified });
		}
	}
	// A live session's cwd counts as a project even before its transcript
	// shows up in the sessions dir scan.
	for (const live of registry.list()) {
		if (!byCwd.has(live.cwd)) {
			byCwd.set(live.cwd, { cwd: live.cwd, sessionCount: 0, lastModified: Date.now() });
		}
	}
	return Array.from(byCwd.values()).sort((a, b) => b.lastModified - a.lastModified);
}

/** Route one authenticated `/api/*` request. WS upgrades are handled upstream. */
export async function handleApi(req: Request, url: URL, ctx: ServeApiContext): Promise<Response> {
	const { pathname } = url;

	if (pathname === "/api/health" && req.method === "GET") {
		return Response.json({ ok: true, version: VERSION });
	}

	if (pathname === "/api/models" && req.method === "GET") {
		return Response.json({ models: ctx.listModels?.() ?? [] });
	}

	if (pathname === "/api/usage" && req.method === "GET") {
		// Same contract as the auth-gateway's /v1/usage: UsageReports minus the
		// heavy provider-specific `raw` payload. AuthStorage caches per
		// credential (5-min TTL), so polling clients don't hammer providers.
		const reports = (await ctx.fetchUsageReports?.(req.signal)) ?? [];
		return Response.json({
			generatedAt: Date.now(),
			reports: reports.map(({ raw: _raw, ...report }) => report),
		});
	}

	if (pathname === "/api/stats" && req.method === "GET") {
		await ensureStatsSynced();
		return Response.json(
			await getDashboardStats(url.searchParams.get("range"), url.searchParams.get("account") ?? undefined),
		);
	}

	if (pathname === "/api/stats/costs" && req.method === "GET") {
		await ensureStatsSynced();
		return Response.json(await getCostDashboardStats(url.searchParams.get("range")));
	}

	if (pathname === "/api/stats/model-dashboard" && req.method === "GET") {
		await ensureStatsSynced();
		return Response.json(await getModelDashboardStats(url.searchParams.get("range")));
	}

	if (pathname === "/api/stats/tools" && req.method === "GET") {
		await ensureStatsSynced();
		return Response.json(await getToolDashboardStats(url.searchParams.get("range")));
	}

	if (pathname === "/api/stats/behavior" && req.method === "GET") {
		await ensureStatsSynced();
		return Response.json(await getBehaviorDashboardStats(url.searchParams.get("range")));
	}

	if (pathname === "/api/stats/gain" && req.method === "GET") {
		await ensureStatsSynced();
		return Response.json(await getGainDashboardStats(url.searchParams.get("range"), url.searchParams.get("project")));
	}

	if (pathname === "/api/stats/recent" && req.method === "GET") {
		await ensureStatsSynced();
		const limit = url.searchParams.get("limit");
		return Response.json(await getRecentRequests(limit ? Number.parseInt(limit, 10) : undefined));
	}

	if (pathname === "/api/stats/errors" && req.method === "GET") {
		await ensureStatsSynced();
		const limit = url.searchParams.get("limit");
		return Response.json(
			await getRecentErrors(url.searchParams.get("range"), limit ? Number.parseInt(limit, 10) : undefined),
		);
	}

	if (pathname === "/api/projects") {
		if (req.method === "GET") {
			return Response.json({ projects: await listProjects(ctx.registry) });
		}
		if (req.method === "POST") {
			const body = await readJsonBody(req);
			if (body instanceof Response) return body;
			const cwd = await validateProjectDir(body.cwd);
			if (cwd instanceof Response) return cwd;
			// No server-side persistence: a project materializes durably once a
			// session is created in it.
			return Response.json({ cwd });
		}
		if (req.method === "DELETE") {
			const cwd = validateProjectPath(url.searchParams.get("cwd"));
			if (cwd instanceof Response) return cwd;
			const target = path.resolve(cwd);
			// Tear down every live session bound to this project first.
			for (const live of ctx.registry.list()) {
				if (path.resolve(live.cwd) === target) await ctx.registry.close(live.id);
			}
			// Then permanently remove every persisted transcript (and its
			// artifacts) for it; once the last one is gone the project drops out
			// of `/api/projects`, since a project is just its sessions' shared cwd.
			const storage = new FileSessionStorage();
			for (const info of await SessionManager.list(cwd)) {
				try {
					await storage.deleteSessionWithArtifacts(info.path);
				} catch (err) {
					if (!isEnoent(err)) {
						return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
					}
				}
			}
			return Response.json({ ok: true });
		}
	}

	if (pathname === "/api/sessions" && req.method === "GET") {
		const cwd = validateProjectPath(url.searchParams.get("cwd"));
		if (cwd instanceof Response) return cwd;
		const limitParam = url.searchParams.get("limit");
		if (limitParam !== null) {
			const limit = Math.min(200, Math.max(1, Number.parseInt(limitParam, 10) || 50));
			const offsetRaw = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
			const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
			const page = await SessionManager.listPage(cwd, offset, limit);
			return Response.json({ sessions: page.sessions.map(toWireSessionInfo), total: page.total });
		}
		const sessions = await SessionManager.list(cwd);
		return Response.json({ sessions: sessions.map(toWireSessionInfo) });
	}

	if (pathname === "/api/sessions" && req.method === "DELETE") {
		const cwd = validateProjectPath(url.searchParams.get("cwd"));
		if (cwd instanceof Response) return cwd;
		const sessionPath = url.searchParams.get("path");
		if (!sessionPath) {
			return Response.json({ error: "path query param required" }, { status: 400 });
		}
		// Constrain deletion to real transcripts inside this project's session dir.
		const sessionDir = path.resolve(SessionManager.getDefaultSessionDir(cwd));
		const resolved = path.resolve(sessionPath);
		if (!resolved.endsWith(".jsonl") || path.dirname(resolved) !== sessionDir) {
			return Response.json({ error: "invalid session path" }, { status: 400 });
		}
		// Tear down any live session bound to this transcript before removing it.
		for (const live of ctx.registry.list()) {
			if (path.resolve(live.sessionPath) === resolved) await ctx.registry.close(live.id);
		}
		try {
			await new FileSessionStorage().deleteSessionWithArtifacts(resolved);
		} catch (err) {
			if (!isEnoent(err)) {
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
			}
		}
		return Response.json({ ok: true });
	}

	if (pathname === "/api/live") {
		if (req.method === "GET") {
			return Response.json({ sessions: ctx.registry.list() });
		}
		if (req.method === "POST") {
			const body = await readJsonBody(req);
			if (body instanceof Response) return body;
			const cwd = await validateProjectDir(body.cwd);
			if (cwd instanceof Response) return cwd;
			const sessionPath = typeof body.sessionPath === "string" ? body.sessionPath : undefined;
			if (sessionPath !== undefined) {
				// switchSession silently starts a fresh session for a missing path;
				// surface a client error instead of resuming into an empty transcript.
				const stat = await fs.stat(sessionPath).catch(() => null);
				if (!stat?.isFile()) {
					return Response.json({ error: `session file not found: ${sessionPath}` }, { status: 400 });
				}
			}
			try {
				return Response.json(await ctx.registry.create(cwd, sessionPath));
			} catch (err) {
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
			}
		}
	}

	const liveMatch = /^\/api\/live\/([^/]+)$/.exec(pathname);
	if (liveMatch && req.method === "DELETE") {
		const closed = await ctx.registry.close(decodeURIComponent(liveMatch[1]));
		if (!closed) {
			return Response.json({ error: "unknown live session" }, { status: 404 });
		}
		return Response.json({ ok: true });
	}

	return Response.json({ error: "not found" }, { status: 404 });
}
