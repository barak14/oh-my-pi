/**
 * One WebSocket connection per open conversation, speaking the RPC frame
 * protocol (`../../rpc/rpc-types`): commands out, responses / session events /
 * extension-UI requests in. Reconnects with capped backoff; consumers
 * rehydrate on every (re)open via `get_state` + `get_messages`.
 */
import type { RpcCommand } from "../../rpc/rpc-types";
import { wsUrl } from "./api";

export type ServerFrame = { type: string } & Record<string, unknown>;

export interface ResponseFrame extends Record<string, unknown> {
	type: string;
	id?: string;
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
}

export type ConnectionStatus = "connecting" | "open" | "closed";

export function isServerFrame(value: unknown): value is ServerFrame {
	if (!value || typeof value !== "object") return false;
	if (!("type" in value)) return false;
	return typeof value.type === "string";
}

export function isResponseFrame(frame: ServerFrame): frame is ResponseFrame {
	return frame.type === "response" && typeof frame.command === "string" && typeof frame.success === "boolean";
}

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;

export class LiveConnection {
	readonly liveId: string;
	#ws: WebSocket | null = null;
	#disposed = false;
	#backoffMs = INITIAL_BACKOFF_MS;
	#reconnectTimer: number | null = null;
	#frameListeners = new Set<(frame: ServerFrame) => void>();
	#statusListeners = new Set<(status: ConnectionStatus) => void>();
	#pending = new Map<string, { resolve: (frame: ResponseFrame) => void; reject: (err: Error) => void }>();
	status: ConnectionStatus = "connecting";

	constructor(liveId: string) {
		this.liveId = liveId;
		this.#connect();
	}

	#setStatus(status: ConnectionStatus): void {
		if (this.status === status) return;
		this.status = status;
		for (const listener of this.#statusListeners) listener(status);
	}

	#connect(): void {
		if (this.#disposed) return;
		this.#setStatus("connecting");
		const ws = new WebSocket(wsUrl(`/api/live/${encodeURIComponent(this.liveId)}/ws`));
		this.#ws = ws;
		ws.onopen = () => {
			this.#backoffMs = INITIAL_BACKOFF_MS;
			this.#setStatus("open");
		};
		ws.onmessage = event => {
			if (typeof event.data !== "string") return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(event.data);
			} catch {
				return;
			}
			if (!isServerFrame(parsed)) return;
			if (isResponseFrame(parsed) && typeof parsed.id === "string") {
				const pending = this.#pending.get(parsed.id);
				if (pending) {
					this.#pending.delete(parsed.id);
					pending.resolve(parsed);
				}
			}
			for (const listener of this.#frameListeners) listener(parsed);
		};
		ws.onclose = () => {
			if (this.#ws !== ws) return;
			this.#ws = null;
			for (const pending of this.#pending.values()) {
				pending.reject(new Error("connection closed"));
			}
			this.#pending.clear();
			if (this.#disposed) {
				this.#setStatus("closed");
				return;
			}
			this.#setStatus("connecting");
			this.#reconnectTimer = window.setTimeout(() => this.#connect(), this.#backoffMs);
			this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS);
		};
	}

	/** Fire-and-forget frame (commands or extension_ui_response frames). */
	sendFrame(frame: object): void {
		this.#ws?.send(JSON.stringify(frame));
	}

	send(command: RpcCommand): void {
		this.sendFrame(command);
	}

	/** Send a command with a correlation id and await its response frame. */
	request(command: RpcCommand): Promise<ResponseFrame> {
		const id = crypto.randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<ResponseFrame>();
		if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
			reject(new Error("connection not open"));
			return promise;
		}
		this.#pending.set(id, { resolve, reject });
		this.sendFrame({ ...command, id });
		return promise;
	}

	subscribe(listener: (frame: ServerFrame) => void): () => void {
		this.#frameListeners.add(listener);
		return () => this.#frameListeners.delete(listener);
	}

	subscribeStatus(listener: (status: ConnectionStatus) => void): () => void {
		this.#statusListeners.add(listener);
		return () => this.#statusListeners.delete(listener);
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#reconnectTimer !== null) {
			window.clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
		this.#ws?.close();
		this.#ws = null;
		this.#setStatus("closed");
	}
}
