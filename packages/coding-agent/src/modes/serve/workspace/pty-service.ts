import type { ServerWebSocket } from "bun";
import { PtySession } from "@oh-my-pi/pi-natives";
import { PTY_MAX_SESSIONS_PER_SOCKET, TERMINAL_OPCODES } from "@omp-desktop/protocol";
import type { WsData } from "../live-sessions";
import { resolveInside } from "./paths";

const MAX_FRAME_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = MAX_FRAME_BYTES - 2;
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

interface LivePty {
	ptyId: string;
	slot: number;
	session: PtySession;
	started: boolean;
	ready: boolean;
	exited: boolean;
	exitCode: number | null;
	pendingOutput: Uint8Array[];
}

interface SocketState {
	ws: WorkspaceSocket;
	open: boolean;
	sessions: Map<string, LivePty>;
	slots: Map<number, LivePty>;
}

const socketStates = new WeakMap<WorkspaceSocket, SocketState>();

function getState(ws: WorkspaceSocket): SocketState {
	const state = socketStates.get(ws);
	if (!state || !state.open) throw new Error("workspace socket is not open");
	return state;
}

function allocateSlot(state: SocketState): number {
	for (let slot = 0; slot < PTY_MAX_SESSIONS_PER_SOCKET; slot += 1) {
		if (!state.slots.has(slot)) return slot;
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
		// Socket teardown owns PTY cleanup; a concurrently closing socket cannot
		// receive the last buffered chunk.
	}
}

function emitOutput(state: SocketState, entry: LivePty, bytes: Uint8Array): void {
	if (state.sessions.get(entry.ptyId) !== entry) return;
	for (let offset = 0; offset < bytes.length; offset += MAX_PAYLOAD_BYTES) {
		const payload = bytes.subarray(offset, Math.min(offset + MAX_PAYLOAD_BYTES, bytes.length));
		const frame = new Uint8Array(payload.length + 2);
		frame[0] = TERMINAL_OPCODES.Output;
		frame[1] = entry.slot;
		frame.set(payload, 2);
		if (entry.ready) sendBinary(state, frame);
		else entry.pendingOutput.push(frame);
	}
}

function removeEntry(state: SocketState, entry: LivePty): void {
	if (state.sessions.get(entry.ptyId) === entry) state.sessions.delete(entry.ptyId);
	if (state.slots.get(entry.slot) === entry) state.slots.delete(entry.slot);
}

function completeExit(state: SocketState, entry: LivePty): void {
	removeEntry(state, entry);
	if (!state.open) return;
	try {
		state.ws.send(
			JSON.stringify({
				type: "workspace.pty.exit.event",
				ptyId: entry.ptyId,
				slot: entry.slot,
				exitCode: entry.exitCode,
			}),
		);
	} catch {
		// The close handler kills all remaining sessions.
	}
}

function finish(state: SocketState, entry: LivePty, exitCode: number | null): void {
	if (state.sessions.get(entry.ptyId) !== entry || entry.exited) return;
	entry.exited = true;
	entry.exitCode = exitCode;
	if (entry.ready) completeExit(state, entry);
}

export function openPtySocket(ws: WorkspaceSocket): void {
	const previous = socketStates.get(ws);
	if (previous?.open) closePtySocket(ws);
	socketStates.set(ws, {
		ws,
		open: true,
		sessions: new Map(),
		slots: new Map(),
	});
}

export function closePtySocket(ws: WorkspaceSocket): void {
	const state = socketStates.get(ws);
	if (!state) return;
	state.open = false;
	socketStates.delete(ws);
	const entries = [...state.sessions.values()];
	state.sessions.clear();
	state.slots.clear();
	for (const entry of entries) {
		try {
			entry.session.kill();
		} catch {
			// A process that raced to exit is already gone.
		}
	}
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
	const entry: LivePty = {
		ptyId,
		slot,
		session,
		started: false,
		ready: false,
		exited: false,
		exitCode: null,
		pendingOutput: [],
	};
	state.sessions.set(ptyId, entry);
	state.slots.set(slot, entry);

	const command = options.command ?? defaultUserShell();
	const args = options.args ?? [];
	const invocation = options.shell ? shellInvocation(command, args) : { application: command, args };
	const cwd = resolveInside(root, options.cwd ?? "");
	let resolveStarted: () => void;
	let rejectStarted: (error: unknown) => void;
	const started = new Promise<void>((resolve, reject) => {
		resolveStarted = resolve;
		rejectStarted = reject;
	});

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
				emitOutput(state, entry, Buffer.from(chunk, "utf8"));
			},
			error => {
				if (state.sessions.get(ptyId) !== entry) return;
				if (error) {
					removeEntry(state, entry);
					rejectStarted(error);
					return;
				}
				entry.started = true;
				resolveStarted();
			},
		);
	} catch (error) {
		removeEntry(state, entry);
		throw error;
	}

	void run.then(
		result => {
			if (!entry.started) {
				removeEntry(state, entry);
				rejectStarted(new Error("PTY exited before it started"));
				return;
			}
			finish(state, entry, result.exitCode ?? null);
		},
		error => {
			if (!entry.started) {
				removeEntry(state, entry);
				rejectStarted(error);
				return;
			}
			finish(state, entry, null);
		},
	);

	await started;
	return { ptyId, slot };
}

/** Release output only after the JSON spawn response has registered the slot client-side. */
export function activate(ws: WorkspaceSocket, ptyId: string): void {
	const state = socketStates.get(ws);
	const entry = state?.sessions.get(ptyId);
	if (!state || !entry || !state.open || entry.ready) return;
	entry.ready = true;
	for (const frame of entry.pendingOutput) sendBinary(state, frame);
	entry.pendingOutput.length = 0;
	if (entry.exited) completeExit(state, entry);
}

export function writeInput(ws: WorkspaceSocket, slot: number, payload: Uint8Array): void {
	const entry = socketStates.get(ws)?.slots.get(slot);
	if (!entry || entry.exited || payload.length === 0) return;
	entry.session.write(inputDecoder.decode(payload));
}

export function resize(ws: WorkspaceSocket, ptyId: string, cols: number, rows: number): void {
	const entry = getState(ws).sessions.get(ptyId);
	if (!entry || entry.exited) throw new Error(`terminal not found: ${ptyId}`);
	entry.session.resize(cols, rows);
}

export function kill(ws: WorkspaceSocket, ptyId: string): void {
	const entry = getState(ws).sessions.get(ptyId);
	if (!entry || entry.exited) throw new Error(`terminal not found: ${ptyId}`);
	entry.session.kill();
}
