import { PtySession } from "@oh-my-pi/pi-natives";
import { PTY_MAX_SESSIONS_PER_SOCKET, type PtySessionInfo, TERMINAL_OPCODES } from "@omp-desktop/protocol";
import type { ServerWebSocket } from "bun";
import type { WsData } from "../live-sessions";
import { resolveInside } from "./paths";

const MAX_FRAME_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = MAX_FRAME_BYTES - 2;
/** Retained output tail per session; replayed on attach. */
const BACKLOG_MAX_BYTES = 2 * 1024 * 1024;
/** Detached sessions whose process already exited are swept after this long. */
const EXITED_RETENTION_MS = 30 * 60 * 1000;
/**
 * Clear screen + scrollback + home. Prefixed to a replay that cannot resume at
 * the client's `since` offset so a surviving terminal does not interleave
 * stale content with the replayed tail.
 */
const CLEAR_SEQUENCE = new Uint8Array([0x1b, 0x5b, 0x32, 0x4a, 0x1b, 0x5b, 0x33, 0x4a, 0x1b, 0x5b, 0x48]);
const inputDecoder = new TextDecoder();

type WorkspaceSocket = ServerWebSocket<WsData>;

export interface PtySpawnOptions {
	cols: number;
	rows: number;
	command?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	shell?: boolean;
}

export interface PtyAttachOptions {
	cols?: number;
	rows?: number;
	/** Output bytes the client already consumed; omitted replays the whole backlog. */
	since?: number;
}

export interface PtyAttachResult {
	ptyId: string;
	slot: number;
	seq: number;
	replayFrom: number;
}

/**
 * A session's binding to one socket. Output is held in `pendingOutput` until
 * the JSON spawn/attach response has registered the slot client-side
 * (`activate`); binary frames carry only the one-byte slot, so a frame arriving
 * before the response would be unroutable.
 */
interface Attachment {
	state: SocketState;
	slot: number;
	ready: boolean;
	pendingOutput: Uint8Array[];
}

/**
 * One daemon-scoped PTY. Sessions outlive sockets: a closing socket detaches
 * its entries (processes keep running, output accrues to `backlog`) and a
 * later `attach` adopts them, replaying `[replayFrom, seq)` from the backlog.
 * Only `kill` or process exit ends a session; exit while detached parks the
 * entry for `EXITED_RETENTION_MS` so a returning client still sees the tail
 * and exit code.
 */
interface PtyEntry {
	ptyId: string;
	root: string;
	title: string;
	cwd: string;
	createdAt: number;
	session: PtySession;
	started: boolean;
	exited: boolean;
	exitCode: number | null;
	/** Total output bytes ever produced; `backlog` covers `[seq - backlogBytes, seq)`. */
	seq: number;
	backlog: Uint8Array[];
	backlogBytes: number;
	attachment: Attachment | null;
	expiry: NodeJS.Timeout | null;
}

interface SocketState {
	ws: WorkspaceSocket;
	open: boolean;
	byId: Map<string, PtyEntry>;
	bySlot: Map<number, PtyEntry>;
}

const registry = new Map<string, PtyEntry>();
const socketStates = new WeakMap<WorkspaceSocket, SocketState>();

function getState(ws: WorkspaceSocket): SocketState {
	const state = socketStates.get(ws);
	if (!state?.open) throw new Error("workspace socket is not open");
	return state;
}

function allocateSlot(state: SocketState): number {
	for (let slot = 0; slot < PTY_MAX_SESSIONS_PER_SOCKET; slot += 1) {
		if (!state.bySlot.has(slot)) return slot;
	}
	throw new Error("too many terminals");
}

function commandEnvironment(extra: Record<string, string> | undefined): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) env[name] = value;
	}
	if (extra) Object.assign(env, extra);
	env.TERM = "xterm-256color";
	return env;
}

function defaultUserShell(): string {
	if (process.platform === "win32") return process.env.COMSPEC || "cmd.exe";
	return process.env.SHELL || "/bin/sh";
}

function quotePosixArgument(argument: string): string {
	return `'${argument.replaceAll("'", `'\\''`)}'`;
}

function quoteCmdArgument(argument: string): string {
	return `"${argument.replaceAll('"', '""')}"`;
}

function shellInvocation(command: string, args: string[]): { application: string; args: string[] } {
	const quote = process.platform === "win32" ? quoteCmdArgument : quotePosixArgument;
	const line = [command, ...args.map(quote)].join(" ");
	if (process.platform === "win32") {
		return { application: process.env.COMSPEC || "cmd.exe", args: ["/c", line] };
	}
	return { application: "/bin/sh", args: ["-c", line] };
}

function sendBinary(state: SocketState, frame: Uint8Array): void {
	if (!state.open) return;
	try {
		state.ws.send(frame);
	} catch {
		// Socket teardown detaches this entry; a concurrently closing socket
		// cannot receive the last buffered chunk.
	}
}

/** Chunk `bytes` into Output frames for the attachment, honoring the ready gate. */
function emitToAttachment(attachment: Attachment, bytes: Uint8Array): void {
	for (let offset = 0; offset < bytes.length; offset += MAX_PAYLOAD_BYTES) {
		const payload = bytes.subarray(offset, Math.min(offset + MAX_PAYLOAD_BYTES, bytes.length));
		const frame = new Uint8Array(payload.length + 2);
		frame[0] = TERMINAL_OPCODES.Output;
		frame[1] = attachment.slot;
		frame.set(payload, 2);
		if (attachment.ready) sendBinary(attachment.state, frame);
		else attachment.pendingOutput.push(frame);
	}
}

/** Append to the retained backlog and forward to the attached socket, if any. */
function recordOutput(entry: PtyEntry, bytes: Uint8Array): void {
	if (registry.get(entry.ptyId) !== entry) return;
	entry.seq += bytes.length;
	if (bytes.length >= BACKLOG_MAX_BYTES) {
		entry.backlog = [bytes.subarray(bytes.length - BACKLOG_MAX_BYTES)];
		entry.backlogBytes = BACKLOG_MAX_BYTES;
	} else {
		entry.backlog.push(bytes);
		entry.backlogBytes += bytes.length;
		while (entry.backlogBytes > BACKLOG_MAX_BYTES && entry.backlog.length > 1) {
			const dropped = entry.backlog.shift();
			if (!dropped) break;
			entry.backlogBytes -= dropped.length;
		}
	}
	if (entry.attachment) emitToAttachment(entry.attachment, bytes);
}

/** Unbind the entry from its socket without touching the process. */
function detach(entry: PtyEntry): void {
	const attachment = entry.attachment;
	if (!attachment) return;
	entry.attachment = null;
	if (attachment.state.byId.get(entry.ptyId) === entry) attachment.state.byId.delete(entry.ptyId);
	if (attachment.state.bySlot.get(attachment.slot) === entry) attachment.state.bySlot.delete(attachment.slot);
}

function discard(entry: PtyEntry): void {
	detach(entry);
	if (entry.expiry !== null) {
		clearTimeout(entry.expiry);
		entry.expiry = null;
	}
	if (registry.get(entry.ptyId) === entry) registry.delete(entry.ptyId);
}

function scheduleExpiry(entry: PtyEntry): void {
	if (entry.expiry !== null) return;
	entry.expiry = setTimeout(() => discard(entry), EXITED_RETENTION_MS);
	entry.expiry.unref?.();
}

/** Send the exit event to the attached socket and drop the entry. */
function deliverExit(entry: PtyEntry): void {
	const attachment = entry.attachment;
	if (attachment) {
		try {
			attachment.state.ws.send(
				JSON.stringify({
					type: "workspace.pty.exit.event",
					ptyId: entry.ptyId,
					slot: attachment.slot,
					exitCode: entry.exitCode,
				}),
			);
		} catch {
			// The close handler detaches remaining sessions.
		}
	}
	discard(entry);
}

function finish(entry: PtyEntry, exitCode: number | null): void {
	if (registry.get(entry.ptyId) !== entry || entry.exited) return;
	entry.exited = true;
	entry.exitCode = exitCode;
	const attachment = entry.attachment;
	if (!attachment?.state.open) {
		detach(entry);
		scheduleExpiry(entry);
		return;
	}
	// Not yet activated: the exit event must trail the replayed/pending output,
	// so `activate` delivers it after flushing.
	if (attachment.ready) deliverExit(entry);
}

export function openPtySocket(ws: WorkspaceSocket): void {
	const previous = socketStates.get(ws);
	if (previous?.open) closePtySocket(ws);
	socketStates.set(ws, {
		ws,
		open: true,
		byId: new Map(),
		bySlot: new Map(),
	});
}

/** Detach (not kill) this socket's sessions; daemon-scoped PTYs keep running. */
export function closePtySocket(ws: WorkspaceSocket): void {
	const state = socketStates.get(ws);
	if (!state) return;
	state.open = false;
	socketStates.delete(ws);
	for (const entry of [...state.byId.values()]) {
		detach(entry);
		if (entry.exited) scheduleExpiry(entry);
	}
	state.byId.clear();
	state.bySlot.clear();
}

export async function spawn(
	ws: WorkspaceSocket,
	root: string,
	options: PtySpawnOptions,
): Promise<{ ptyId: string; slot: number }> {
	const state = getState(ws);
	const slot = allocateSlot(state);
	const ptyId = crypto.randomUUID();
	const session = new PtySession();
	const command = options.command ?? defaultUserShell();
	const args = options.args ?? [];
	const entry: PtyEntry = {
		ptyId,
		root,
		title: options.command ?? (command.split(/[\\/]/).pop() || command),
		cwd: options.cwd ?? "",
		createdAt: Date.now(),
		session,
		started: false,
		exited: false,
		exitCode: null,
		seq: 0,
		backlog: [],
		backlogBytes: 0,
		attachment: { state, slot, ready: false, pendingOutput: [] },
		expiry: null,
	};
	registry.set(ptyId, entry);
	state.byId.set(ptyId, entry);
	state.bySlot.set(slot, entry);

	const invocation = options.shell ? shellInvocation(command, args) : { application: command, args };
	const cwd = resolveInside(root, options.cwd ?? "");
	const { promise: started, resolve: resolveStarted, reject: rejectStarted } = Promise.withResolvers<void>();

	let run: Promise<{ exitCode?: number; cancelled: boolean; timedOut: boolean }>;
	try {
		run = session.startArgv(
			{
				application: invocation.application,
				args: invocation.args,
				cwd,
				env: commandEnvironment(options.env),
				cols: options.cols,
				rows: options.rows,
			},
			(error, chunk) => {
				if (error || chunk.length === 0) return;
				recordOutput(entry, Buffer.from(chunk, "utf8"));
			},
			error => {
				if (registry.get(ptyId) !== entry) return;
				if (error) {
					discard(entry);
					rejectStarted(error);
					return;
				}
				entry.started = true;
				resolveStarted();
			},
		);
	} catch (error) {
		discard(entry);
		throw error;
	}

	void run.then(
		result => {
			if (!entry.started) {
				discard(entry);
				rejectStarted(new Error("PTY exited before it started"));
				return;
			}
			finish(entry, result.exitCode ?? null);
		},
		error => {
			if (!entry.started) {
				discard(entry);
				rejectStarted(error);
				return;
			}
			finish(entry, null);
		},
	);

	await started;
	return { ptyId, slot };
}

/** Detached (and lingering exited) sessions for a project root. */
export function list(root: string): PtySessionInfo[] {
	const sessions: PtySessionInfo[] = [];
	for (const entry of registry.values()) {
		if (entry.root !== root) continue;
		sessions.push({
			ptyId: entry.ptyId,
			title: entry.title,
			cwd: entry.cwd,
			createdAt: entry.createdAt,
			attached: entry.attachment?.state.open ?? false,
			exited: entry.exited,
			exitCode: entry.exitCode,
		});
	}
	sessions.sort((a, b) => a.createdAt - b.createdAt);
	return sessions;
}

/**
 * Adopt a daemon-scoped session onto this socket. Queues the backlog tail
 * `[replayFrom, seq)` behind the ready gate; `activate` flushes it (and the
 * exit event, for sessions that already exited). Attaching a session owned by
 * another live socket steals it: the previous owner receives an exit event so
 * its client-side registration unwinds.
 */
export function attach(ws: WorkspaceSocket, ptyId: string, options: PtyAttachOptions): PtyAttachResult {
	const state = getState(ws);
	const entry = registry.get(ptyId);
	if (!entry) throw new Error(`terminal not found: ${ptyId}`);
	if (entry.expiry !== null) {
		clearTimeout(entry.expiry);
		entry.expiry = null;
	}
	const previous = entry.attachment;
	if (previous) {
		if (previous.state.ws === ws) throw new Error("terminal already attached to this connection");
		if (previous.state.open) {
			try {
				previous.state.ws.send(
					JSON.stringify({
						type: "workspace.pty.exit.event",
						ptyId: entry.ptyId,
						slot: previous.slot,
						exitCode: null,
					}),
				);
			} catch {
				// The previous socket is tearing down; its close handler detaches.
			}
		}
		detach(entry);
	}

	const slot = allocateSlot(state);
	const attachment: Attachment = { state, slot, ready: false, pendingOutput: [] };
	entry.attachment = attachment;
	state.byId.set(entry.ptyId, entry);
	state.bySlot.set(slot, entry);

	if (!entry.exited && options.cols !== undefined && options.rows !== undefined) {
		entry.session.resize(options.cols, options.rows);
	}

	const backlogStart = entry.seq - entry.backlogBytes;
	const since = options.since;
	const resumable = since !== undefined && since >= backlogStart && since <= entry.seq;
	const replayFrom = resumable ? since : backlogStart;
	if (since !== undefined && replayFrom > since) emitToAttachment(attachment, CLEAR_SEQUENCE);
	let skip = replayFrom - backlogStart;
	for (const chunk of entry.backlog) {
		if (skip >= chunk.length) {
			skip -= chunk.length;
			continue;
		}
		emitToAttachment(attachment, skip > 0 ? chunk.subarray(skip) : chunk);
		skip = 0;
	}
	return { ptyId: entry.ptyId, slot, seq: entry.seq, replayFrom };
}

/** Release output only after the JSON spawn/attach response has registered the slot client-side. */
export function activate(ws: WorkspaceSocket, ptyId: string): void {
	const state = socketStates.get(ws);
	const entry = state?.byId.get(ptyId);
	const attachment = entry?.attachment;
	if (!state || !entry || !attachment || attachment.state !== state || !state.open || attachment.ready) return;
	attachment.ready = true;
	for (const frame of attachment.pendingOutput) sendBinary(state, frame);
	attachment.pendingOutput.length = 0;
	if (entry.exited) deliverExit(entry);
}

export function writeInput(ws: WorkspaceSocket, slot: number, payload: Uint8Array): void {
	const entry = socketStates.get(ws)?.bySlot.get(slot);
	if (!entry || entry.exited || payload.length === 0) return;
	entry.session.write(inputDecoder.decode(payload));
}

export function resize(ws: WorkspaceSocket, ptyId: string, cols: number, rows: number): void {
	const entry = getState(ws).byId.get(ptyId);
	if (!entry || entry.exited) throw new Error(`terminal not found: ${ptyId}`);
	entry.session.resize(cols, rows);
}

/**
 * Terminate a session by id — attached or detached. Killing a lingering
 * exited-detached entry just discards it.
 */
export function kill(ws: WorkspaceSocket, ptyId: string): void {
	getState(ws);
	const entry = registry.get(ptyId);
	if (!entry) throw new Error(`terminal not found: ${ptyId}`);
	if (entry.exited) {
		discard(entry);
		return;
	}
	entry.session.kill();
}
