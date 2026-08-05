/**
 * Serve mode: local web UI server over HTTP + WebSocket.
 *
 * One process hosts many live agent sessions across many project
 * directories. REST handles listing/lifecycle (`http.ts`); each live session
 * speaks the RPC frame protocol over `/api/live/:id/ws`; the React client is
 * served statically (`static-assets.ts`).
 */
import { timingSafeEqual } from "node:crypto";
import type { Model, UsageReport } from "@oh-my-pi/pi-ai";
import type { Server } from "bun";
import type { ServeSessionFactory } from "../../main";
import { handleApi } from "./http";
import { LiveSessionRegistry, type WsData } from "./live-sessions";
import { ensureClientBuild, handleStatic } from "./static-assets";
import { closeWorkspaceSocket, handleWorkspaceMessage, openWorkspaceSocket } from "./workspace/ws";

export interface ServeOptions {
	port: number;
	host: string;
	/** Bearer/query auth token; `null` disables auth (`--no-auth`). */
	token: string | null;
	/** Per-credential usage/quota fetch for `/api/usage`; wired from the CLI's AuthStorage. */
	fetchUsageReports?: (signal?: AbortSignal) => Promise<UsageReport[] | null>;
	/** Global model catalog for `/api/models` (pre-session UI); wired from the CLI's ModelRegistry. */
	listModels?: () => Model[];
}

export interface ServeServerHandle {
	server: Server<WsData>;
	registry: LiveSessionRegistry;
	/** Bound port (differs from the requested one when `port: 0`). */
	port: number;
	stop(): Promise<void>;
}

const LIVE_WS_ROUTE = /^\/api\/live\/([^/]+)\/ws$/;
const WORKSPACE_WS_ROUTE = "/api/workspace/ws";

/** Reclaim a live session after this long with no subscribers (and not mid-turn). */
const LIVE_SESSION_IDLE_MS = 30 * 60_000;
/** How often the idle sweep runs. */
const LIVE_SESSION_SWEEP_MS = 60_000;

function timingSafeEqualStr(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function isAuthorized(req: Request, url: URL, token: string | null): boolean {
	if (token === null) return true;
	const header = req.headers.get("authorization");
	if (header?.startsWith("Bearer ") && timingSafeEqualStr(header.slice("Bearer ".length), token)) {
		return true;
	}
	// Browsers cannot set headers on WebSocket connects; allow `?token=`.
	const query = url.searchParams.get("token");
	return query !== null && timingSafeEqualStr(query, token);
}

/**
 * Start the serve server. Separated from {@link runServeMode} so tests can
 * bind `port: 0` and stop the server without process-level side effects.
 */
export async function startServeServer(
	createSession: ServeSessionFactory,
	options: ServeOptions,
): Promise<ServeServerHandle> {
	const registry = new LiveSessionRegistry(createSession);
	await ensureClientBuild();

	const server = Bun.serve<WsData>({
		port: options.port,
		hostname: options.host,
		async fetch(req, srv) {
			const url = new URL(req.url);
			if (!url.pathname.startsWith("/api/")) {
				if (req.method !== "GET" && req.method !== "HEAD") {
					return new Response("Method Not Allowed", { status: 405 });
				}
				return handleStatic(url.pathname);
			}

			if (!isAuthorized(req, url, options.token)) {
				return Response.json({ error: "unauthorized" }, { status: 401 });
			}

			if (url.pathname === WORKSPACE_WS_ROUTE) {
				if (srv.upgrade(req, { data: { kind: "workspace" } })) {
					return undefined;
				}
				return Response.json({ error: "websocket upgrade required" }, { status: 400 });
			}

			const wsMatch = LIVE_WS_ROUTE.exec(url.pathname);
			if (wsMatch) {
				const liveId = decodeURIComponent(wsMatch[1]);
				if (!registry.has(liveId)) {
					return Response.json({ error: "unknown live session" }, { status: 404 });
				}
				// A reconnecting subscriber names the last frame it applied so the
				// registry can replay the gap instead of making it re-fetch the
				// whole transcript. A first attach omits the parameter entirely, and
				// `Number(null)` is 0 — so an absent value must not reach the parse,
				// or every fresh socket would claim it had already applied nothing
				// and get the whole backlog replayed.
				const requestedSeq = url.searchParams.get("afterSeq");
				const parsedSeq = requestedSeq === null ? Number.NaN : Number(requestedSeq);
				const afterSeq = Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : undefined;
				if (srv.upgrade(req, { data: { kind: "live", liveId, afterSeq } })) {
					return undefined;
				}
				return Response.json({ error: "websocket upgrade required" }, { status: 400 });
			}

			try {
				return await handleApi(req, url, {
					registry,
					fetchUsageReports: options.fetchUsageReports,
					listModels: options.listModels,
				});
			} catch (err) {
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
			}
		},
		websocket: {
			open(ws) {
				if (ws.data.kind === "workspace") {
					openWorkspaceSocket(ws);
					return;
				}
				// `addSocket` sends the `ready` frame itself: it carries the resume
				// verdict and must precede any replayed frames.
				if (!registry.addSocket(ws.data.liveId, ws)) {
					ws.close(1011, "unknown live session");
				}
			},
			message(ws, raw) {
				const message = typeof raw === "string" ? raw : Buffer.from(raw);
				if (ws.data.kind === "workspace") {
					handleWorkspaceMessage(ws, message);
					return;
				}
				registry.handleSocketMessage(ws, message);
			},
			close(ws) {
				if (ws.data.kind === "workspace") {
					closeWorkspaceSocket(ws);
					return;
				}
				// Sockets are subscribers, not owners: the session keeps running.
				registry.removeSocket(ws.data.liveId, ws);
			},
		},
	});

	// Reclaim subscriber-less, settled sessions so a long-lived serve process
	// does not accumulate them; unref so the timer never keeps the process alive.
	const gc = setInterval(() => void registry.sweepIdle(LIVE_SESSION_IDLE_MS), LIVE_SESSION_SWEEP_MS);
	gc.unref();

	return {
		server,
		registry,
		port: server.port ?? options.port,
		stop: async () => {
			clearInterval(gc);
			await registry.closeAll();
			server.stop(true);
		},
	};
}

/** CLI entrypoint: start the server, print the URL, and park until a signal. */
export async function runServeMode(createSession: ServeSessionFactory, options: ServeOptions): Promise<never> {
	let handle: ServeServerHandle;
	try {
		handle = await startServeServer(createSession, options);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		process.stderr.write(
			`Failed to start web UI server on ${options.host}:${options.port}: ${message}\n` +
				`Pick a different port with --port <n>.\n`,
		);
		process.exit(1);
	}

	// The clickable token URL is for humans at a terminal. Under a supervisor
	// (desktop shell piping stdout to a log file) the token must not land in
	// logs — the supervisor already holds it.
	const tokenSuffix = options.token ? (process.stdout.isTTY ? `/?token=${options.token}` : "/?token=<redacted>") : "/";
	process.stdout.write(`Web UI: http://${options.host}:${handle.port}${tokenSuffix}\n`);
	if (options.host !== "127.0.0.1" && options.host !== "localhost" && options.host !== "::1") {
		process.stderr.write(
			`Warning: bound to non-loopback host ${options.host}; anyone who can reach it` +
				`${options.token ? " with the token" : ""} controls this agent.\n`,
		);
	}

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		await handle.stop();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());

	// Park until a signal handler exits the process.
	const { promise } = Promise.withResolvers<never>();
	return await promise;
}
