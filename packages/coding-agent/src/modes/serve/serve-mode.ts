/**
 * Serve mode: local web UI server over HTTP + WebSocket.
 *
 * One process hosts many live agent sessions across many project
 * directories. REST handles listing/lifecycle (`http.ts`); each live session
 * speaks the RPC frame protocol over `/api/live/:id/ws`; the React client is
 * served statically (`static-assets.ts`).
 */
import { timingSafeEqual } from "node:crypto";
import type { Server } from "bun";
import type { ServeSessionFactory } from "../../main";
import { handleApi } from "./http";
import { LiveSessionRegistry, type WsData } from "./live-sessions";
import { ensureClientBuild, handleStatic } from "./static-assets";

export interface ServeOptions {
	port: number;
	host: string;
	/** Bearer/query auth token; `null` disables auth (`--no-auth`). */
	token: string | null;
}

export interface ServeServerHandle {
	server: Server<WsData>;
	registry: LiveSessionRegistry;
	/** Bound port (differs from the requested one when `port: 0`). */
	port: number;
	stop(): Promise<void>;
}

const LIVE_WS_ROUTE = /^\/api\/live\/([^/]+)\/ws$/;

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

			const wsMatch = LIVE_WS_ROUTE.exec(url.pathname);
			if (wsMatch) {
				const liveId = decodeURIComponent(wsMatch[1]);
				if (!registry.has(liveId)) {
					return Response.json({ error: "unknown live session" }, { status: 404 });
				}
				if (srv.upgrade(req, { data: { liveId } })) {
					return undefined;
				}
				return Response.json({ error: "websocket upgrade required" }, { status: 400 });
			}

			try {
				return await handleApi(req, url, { registry });
			} catch (err) {
				return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
			}
		},
		websocket: {
			open(ws) {
				if (!registry.addSocket(ws.data.liveId, ws)) {
					ws.close(1011, "unknown live session");
					return;
				}
				ws.send(JSON.stringify({ type: "ready" }));
			},
			message(ws, raw) {
				registry.handleSocketMessage(ws, typeof raw === "string" ? raw : Buffer.from(raw));
			},
			close(ws) {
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

	const tokenSuffix = options.token ? `/?token=${options.token}` : "/";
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
