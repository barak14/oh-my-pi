/**
 * Live agent sessions hosted by `omp serve`.
 *
 * Each open conversation is one {@link AgentSession} plus one transport-
 * agnostic RPC session host whose outbound frames are broadcast to every
 * WebSocket subscriber. Sessions survive their sockets: closing the browser
 * tab leaves the agent running; only an explicit close (or server shutdown)
 * disposes the session.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { ServerWebSocket } from "bun";
import type { ServeSessionFactory } from "../../main";
import { enterPlanMode, shouldArmPlanOnStartup } from "../../plan-mode/controller";
import type { AgentSession } from "../../session/agent-session";
import { createRpcSessionHost, type RpcSessionHost } from "../rpc/rpc-mode";

/** Per-socket data attached at upgrade time. */
export type WsData = { kind: "live"; liveId: string } | { kind: "workspace" };

export interface LiveSessionInfo {
	id: string;
	cwd: string;
	sessionPath: string;
	streaming: boolean;
}

interface LiveSession {
	id: string;
	cwd: string;
	session: AgentSession;
	host: RpcSessionHost;
	sockets: Set<ServerWebSocket<WsData>>;
	/** Epoch ms since the last subscriber detached; null while any socket is attached. */
	idleSince: number | null;
}

export class LiveSessionRegistry {
	#sessions = new Map<string, LiveSession>();
	readonly #createSession: ServeSessionFactory;

	constructor(createSession: ServeSessionFactory) {
		this.#createSession = createSession;
	}

	has(id: string): boolean {
		return this.#sessions.has(id);
	}

	list(): LiveSessionInfo[] {
		return Array.from(this.#sessions.values(), live => ({
			id: live.id,
			cwd: live.cwd,
			sessionPath: live.session.sessionFile ?? "",
			streaming: live.session.isStreaming,
		}));
	}

	/**
	 * Create a live session in `cwd`; with `sessionPath`, resume that persisted
	 * transcript (same mechanism as ACP `session/load`: fresh session, then
	 * `switchSession`). On any failure the half-built session is disposed.
	 */
	async create(cwd: string, sessionPath?: string): Promise<LiveSessionInfo> {
		const { session, setToolUIContext, eventBus, lspServers, mcpManager } = await this.#createSession(cwd);
		try {
			if (sessionPath) {
				const loaded = await session.switchSession(sessionPath);
				if (!loaded) {
					throw new Error(`Session load was cancelled: ${sessionPath}`);
				}
			}
		} catch (err) {
			await session.dispose();
			throw err;
		}

		// The TUI arms `plan.defaultOnStartup` during its bootstrap and print mode
		// does it before the first prompt; serve had no equivalent, so the setting
		// silently did nothing for desktop sessions. Resumed transcripts are
		// excluded by the same fresh-session check the other two use.
		if (shouldArmPlanOnStartup(session)) {
			try {
				await enterPlanMode(session, { applyPlanModel: true });
			} catch (err) {
				logger.warn("Failed to arm plan mode on session startup", { error: String(err) });
			}
		}

		// Stable handle for the registry map; the session's own id mutates on
		// new_session/switch_session frames, so callers address the handle.
		const id = session.sessionId;
		const sockets = new Set<ServerWebSocket<WsData>>();
		const host = await createRpcSessionHost({
			session,
			output: frame => {
				const serialized = JSON.stringify(frame);
				for (const ws of sockets) {
					ws.send(serialized);
				}
			},
			setToolUIContext,
			eventBus,
			lspServers,
			mcpManager,
			performShutdown: async () => {
				await this.close(id);
			},
		});
		this.#sessions.set(id, { id, cwd, session, host, sockets, idleSince: Date.now() });
		return { id, cwd, sessionPath: session.sessionFile ?? "", streaming: session.isStreaming };
	}

	/** Dispose a live session and disconnect its subscribers. */
	async close(id: string): Promise<boolean> {
		const live = this.#sessions.get(id);
		if (!live) return false;
		this.#sessions.delete(id);
		await live.host.dispose();
		await live.session.dispose();
		for (const ws of live.sockets) {
			ws.close(1001, "session closed");
		}
		live.sockets.clear();
		return true;
	}

	async closeAll(): Promise<void> {
		const ids = Array.from(this.#sessions.keys());
		await Promise.allSettled(ids.map(id => this.close(id)));
	}

	/** Attach a subscriber socket; false when the live session is unknown. */
	addSocket(id: string, ws: ServerWebSocket<WsData>): boolean {
		if (ws.data.kind !== "live") return false;
		const live = this.#sessions.get(id);
		if (!live) return false;
		live.sockets.add(ws);
		live.idleSince = null;
		return true;
	}

	removeSocket(id: string, ws: ServerWebSocket<WsData>): void {
		if (ws.data.kind !== "live") return;
		const live = this.#sessions.get(id);
		if (!live) return;
		live.sockets.delete(ws);
		// Sockets are subscribers, not owners; mark idle when the last one leaves.
		if (live.sockets.size === 0) live.idleSince = Date.now();
	}

	/**
	 * Close live sessions with no subscribers for at least `idleMs` that are not
	 * mid-turn, reclaiming them from a long-lived serve process. Returns the ids
	 * closed; their transcripts persist, so a client can resume via `create`.
	 */
	async sweepIdle(idleMs: number, now: number = Date.now()): Promise<string[]> {
		const stale: string[] = [];
		for (const live of this.#sessions.values()) {
			if (isIdleForGc({ idleSince: live.idleSince, streaming: live.session.isStreaming }, idleMs, now)) {
				stale.push(live.id);
			}
		}
		for (const id of stale) await this.close(id);
		return stale;
	}

	/** Route one inbound WebSocket frame to the session's RPC host. */
	handleSocketMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
		if (ws.data.kind !== "live") return;
		const live = this.#sessions.get(ws.data.liveId);
		if (!live) {
			ws.close(1011, "unknown live session");
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
		} catch {
			ws.send(JSON.stringify({ type: "response", command: "unknown", success: false, error: "invalid JSON" }));
			return;
		}
		try {
			const awaited = live.host.dispatchFrame(parsed);
			awaited?.catch((err: unknown) => {
				ws.send(
					JSON.stringify({
						type: "response",
						command: "unknown",
						success: false,
						error: `Failed to dispatch command: ${err instanceof Error ? err.message : String(err)}`,
					}),
				);
			});
		} catch (err) {
			ws.send(
				JSON.stringify({
					type: "response",
					command: "unknown",
					success: false,
					error: `Failed to dispatch command: ${err instanceof Error ? err.message : String(err)}`,
				}),
			);
		}
	}
}

/** Whether a live session is eligible for idle GC: unsubscribed, settled, and past the grace window. */
export function isIdleForGc(
	state: { idleSince: number | null; streaming: boolean },
	idleMs: number,
	now: number,
): boolean {
	if (state.idleSince === null) return false;
	if (state.streaming) return false;
	return now - state.idleSince >= idleMs;
}
