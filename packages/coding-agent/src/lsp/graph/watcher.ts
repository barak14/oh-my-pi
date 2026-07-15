/**
 * Graphify watcher manager — spawns `graphify watch <cwd>` as an OMP-managed
 * child process so `graphify-out/graph.json` stays fresh between commits
 * without the user having to run a separate terminal.
 *
 * Lifecycle pattern modeled on `lsp/client.ts`'s `shutdownClient` /
 * `shutdownAll` + SIGINT/SIGTERM/beforeExit teardown set (lines 773–973).
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as piUtils from "@oh-my-pi/pi-utils";

const { logger } = piUtils;

// =============================================================================
// Public types
// =============================================================================

/** Outcome of an {@link ensureGraphifyWatcher} call. */
export type WatcherStatus =
	| { kind: "managed"; pid: number; cwd: string; startedAtIso: string }
	| { kind: "external"; pid: number; cwd: string }
	| { kind: "disabled"; reason: string }
	| { kind: "unavailable"; reason: string };

/** Spawned-process surface — narrow contract `spawnGraphifyWatch` returns and the watcher manager consumes. */
export interface SpawnedGraphifyProc {
	readonly pid: number;
	readonly exited: Promise<number>;
	kill(signal?: number | NodeJS.Signals): void;
}

/** PID-file shape persisted to `~/.omp/graphify-watch/<encoded>.json`. */
export interface GraphifyWatchPidFile {
	pid: number;
	cwd: string;
	started_at_iso: string;
	graphify_path: string;
}

// =============================================================================
// Internal state
// =============================================================================

interface ManagedEntry {
	proc: SpawnedGraphifyProc;
	pid: number;
	cwd: string;
	pidFilePath: string;
	startedAtIso: string;
	graphifyPath: string;
	attempts: number;
	disposed: boolean;
}

type WatcherState = { kind: "managed"; entry: ManagedEntry } | { kind: "disabled"; reason: string };

const DEFAULT_RESTART_BACKOFF_MS: readonly number[] = [1_000, 5_000, 30_000];
let restartBackoffMs: readonly number[] = DEFAULT_RESTART_BACKOFF_MS;

const watchers = new Map<string, WatcherState>();
const pendingTasks = new Set<Promise<unknown>>();
let warnedUnknownEnv = false;

// =============================================================================
// Helpers
// =============================================================================

/**
 * Encode a cwd into a filesystem-safe stem for the PID file.
 * Mirrors the shape used by `getEncodedProjectName` in `task/worktree.ts` so
 * a stale PID can be inspected by humans alongside other per-project state.
 */
function encodeCwd(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function pidFilePathFor(cwd: string): string {
	return path.join(piUtils.getGraphifyWatchDir(), `${encodeCwd(cwd)}.json`);
}

function trackTask<T>(p: Promise<T>): Promise<T> {
	pendingTasks.add(p);
	void p.finally(() => {
		pendingTasks.delete(p);
	});
	return p;
}

/**
 * Liveness probe via signal 0. Returns true on EPERM (process exists but
 * isn't ours to signal) and false on ESRCH or any other error.
 */
function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EPERM") return true;
		return false;
	}
}

async function readPidFile(p: string): Promise<GraphifyWatchPidFile | null> {
	try {
		const raw = (await Bun.file(p).json()) as unknown;
		if (
			typeof raw === "object" &&
			raw !== null &&
			typeof (raw as GraphifyWatchPidFile).pid === "number" &&
			typeof (raw as GraphifyWatchPidFile).cwd === "string"
		) {
			return raw as GraphifyWatchPidFile;
		}
		return null;
	} catch (err) {
		if (piUtils.isEnoent(err)) return null;
		// Malformed JSON / permission error → treat as missing so the slot can be reclaimed.
		logger.debug("graphify-watcher: PID file unreadable", { path: p, err });
		return null;
	}
}

async function writePidFile(p: string, contents: GraphifyWatchPidFile): Promise<void> {
	await fs.mkdir(path.dirname(p), { recursive: true });
	await Bun.write(p, JSON.stringify(contents));
}

async function unlinkPidFile(p: string): Promise<void> {
	try {
		await fs.unlink(p);
	} catch (err) {
		if (!piUtils.isEnoent(err)) {
			logger.debug("graphify-watcher: failed to remove PID file", { path: p, err });
		}
	}
}

async function graphJsonExists(cwd: string): Promise<boolean> {
	try {
		return await Bun.file(path.join(cwd, "graphify-out", "graph.json")).exists();
	} catch {
		return false;
	}
}

function readEnvMode(): "auto" | "always" | "never" {
	const raw = process.env.OMP_GRAPHIFY_WATCH;
	if (raw === undefined || raw === "") return "auto";
	if (raw === "auto" || raw === "always" || raw === "never") return raw;
	if (!warnedUnknownEnv) {
		warnedUnknownEnv = true;
		logger.warn("graphify-watcher: ignoring unrecognized OMP_GRAPHIFY_WATCH value; using 'auto'", { value: raw });
	}
	return "auto";
}

// =============================================================================
// Spawn wrapper (test seam)
// =============================================================================

/**
 * Spawn `graphify watch <cwd>` and return a narrow handle.
 *
 * Extracted as a module-level export so tests can `vi.spyOn(watcherModule,
 * "spawnGraphifyWatch")` and substitute fake processes without mocking
 * `Bun.spawn` globally. Pipes stdout/stderr through `logger.debug`
 * fire-and-forget — never blocks the caller on the watcher's output.
 */
export function spawnGraphifyWatch(graphifyPath: string, cwd: string): SpawnedGraphifyProc {
	const proc = Bun.spawn([graphifyPath, "watch", cwd], {
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	void pipeToDebugLog(proc.stdout as ReadableStream<Uint8Array>, "stdout", cwd);
	void pipeToDebugLog(proc.stderr as ReadableStream<Uint8Array>, "stderr", cwd);
	return {
		pid: proc.pid,
		exited: proc.exited,
		kill: (signal?: number | NodeJS.Signals): void => {
			proc.kill(signal as number | undefined);
		},
	};
}

async function pipeToDebugLog(
	stream: ReadableStream<Uint8Array> | null | undefined,
	label: "stdout" | "stderr",
	cwd: string,
): Promise<void> {
	if (!stream) return;
	const decoder = new TextDecoder();
	try {
		for await (const chunk of piUtils.readLines(stream)) {
			const text = decoder.decode(chunk).replace(/\r?\n$/, "");
			if (!text) continue;
			logger.debug(`graphify-watch[${label}]`, { cwd, line: text });
		}
	} catch (err) {
		logger.debug("graphify-watcher: log pipe error", { label, cwd, err });
	}
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Detect graphify and spawn `graphify watch <cwd>` if appropriate.
 *
 * Idempotent within an OMP session — subsequent calls for the same cwd
 * return the cached managed/disabled status without re-spawning. Honors
 * `OMP_GRAPHIFY_WATCH` (`auto` (default) | `always` | `never`).
 *
 * **External-watcher policy**: any pre-existing live PID file is treated
 * as `external`, regardless of who wrote it. We can't reliably tell
 * whether it came from another live OMP session, the user's manual
 * `graphify watch`, or a sibling process — and the safe choice is to
 * defer rather than double-spawn. Stale PID files (process gone) are
 * reclaimed silently.
 */
export async function ensureGraphifyWatcher(cwd: string): Promise<WatcherStatus> {
	const absCwd = path.resolve(cwd);

	const cached = watchers.get(absCwd);
	if (cached) {
		if (cached.kind === "disabled") {
			return { kind: "disabled", reason: cached.reason };
		}
		return {
			kind: "managed",
			pid: cached.entry.pid,
			cwd: cached.entry.cwd,
			startedAtIso: cached.entry.startedAtIso,
		};
	}

	const mode = readEnvMode();
	if (mode === "never") {
		watchers.set(absCwd, { kind: "disabled", reason: "OMP_GRAPHIFY_WATCH=never" });
		return { kind: "disabled", reason: "OMP_GRAPHIFY_WATCH=never" };
	}

	const graphifyPath = piUtils.$which("graphify");
	if (!graphifyPath) {
		return { kind: "unavailable", reason: "graphify not on PATH" };
	}

	if (mode !== "always") {
		const exists = await graphJsonExists(absCwd);
		if (!exists) {
			return { kind: "unavailable", reason: "graphify-out/graph.json not present" };
		}
	}

	const pidPath = pidFilePathFor(absCwd);
	const existing = await readPidFile(pidPath);
	if (existing && isPidAlive(existing.pid)) {
		return { kind: "external", pid: existing.pid, cwd: absCwd };
	}
	if (existing) {
		// Stale entry → reclaim slot.
		await unlinkPidFile(pidPath);
	}

	return await spawnAndRegister(absCwd, graphifyPath, pidPath);
}

async function spawnAndRegister(absCwd: string, graphifyPath: string, pidPath: string): Promise<WatcherStatus> {
	let proc: SpawnedGraphifyProc;
	try {
		proc = spawnGraphifyWatch(graphifyPath, absCwd);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		return { kind: "unavailable", reason: `graphify spawn failed: ${reason}` };
	}

	const startedAtIso = new Date().toISOString();
	const entry: ManagedEntry = {
		proc,
		pid: proc.pid,
		cwd: absCwd,
		pidFilePath: pidPath,
		startedAtIso,
		graphifyPath,
		attempts: 0,
		disposed: false,
	};
	watchers.set(absCwd, { kind: "managed", entry });

	try {
		await writePidFile(pidPath, {
			pid: proc.pid,
			cwd: absCwd,
			started_at_iso: startedAtIso,
			graphify_path: graphifyPath,
		});
	} catch (err) {
		logger.warn("graphify-watcher: failed to write PID file", { path: pidPath, err });
	}

	scheduleExitWatch(absCwd, entry);

	return { kind: "managed", pid: proc.pid, cwd: absCwd, startedAtIso };
}

function scheduleExitWatch(absCwd: string, entry: ManagedEntry): void {
	// Not tracked — exit may not happen for the lifetime of the process. The
	// downstream `scheduleRestart` IS tracked so tests can drain the retry loop.
	void (async () => {
		const exitCode = await entry.proc.exited.catch(() => undefined);
		if (entry.disposed) return;
		const current = watchers.get(absCwd);
		if (current?.kind !== "managed" || current.entry !== entry) return;
		void trackTask(scheduleRestart(absCwd, entry, exitCode));
	})();
}

async function scheduleRestart(absCwd: string, prev: ManagedEntry, exitCode: number | undefined): Promise<void> {
	const graphifyPath = prev.graphifyPath;
	const pidFilePath = prev.pidFilePath;
	let attempts = prev.attempts + 1;

	while (attempts <= restartBackoffMs.length) {
		const delay = restartBackoffMs[attempts - 1] ?? restartBackoffMs.at(-1) ?? 1_000;
		await Bun.sleep(delay);
		if (prev.disposed) return;
		const cur = watchers.get(absCwd);
		if (cur?.kind !== "managed" || cur.entry !== prev) return;

		let nextProc: SpawnedGraphifyProc;
		try {
			nextProc = spawnGraphifyWatch(graphifyPath, absCwd);
		} catch (err) {
			logger.warn("graphify-watcher: respawn failed", { cwd: absCwd, attempt: attempts, err });
			attempts += 1;
			continue;
		}
		const startedAtIso = new Date().toISOString();
		const next: ManagedEntry = {
			proc: nextProc,
			pid: nextProc.pid,
			cwd: absCwd,
			pidFilePath,
			startedAtIso,
			graphifyPath,
			attempts,
			disposed: false,
		};
		watchers.set(absCwd, { kind: "managed", entry: next });
		void trackTask(
			writePidFile(pidFilePath, {
				pid: nextProc.pid,
				cwd: absCwd,
				started_at_iso: startedAtIso,
				graphify_path: graphifyPath,
			}).catch(err => {
				logger.debug("graphify-watcher: respawn PID-file write failed", { err });
			}),
		);
		scheduleExitWatch(absCwd, next);
		return;
	}

	logger.warn(
		"graphify watcher failed to stay alive after 3 restart attempts; falling back to staleness-only mode for this session",
		{ cwd: absCwd, exitCode },
	);
	watchers.set(absCwd, { kind: "disabled", reason: "crashed-out-of-retries" });
	await unlinkPidFile(pidFilePath);
}

/**
 * Send SIGTERM (then SIGKILL after 2s) to every OMP-managed watcher,
 * remove its PID file, and clear the in-memory map. Safe to call multiple
 * times; safe to call when no watchers are managed.
 */
export async function shutdownAllWatchers(): Promise<void> {
	const entries: ManagedEntry[] = [];
	for (const state of watchers.values()) {
		if (state.kind === "managed") entries.push(state.entry);
	}
	watchers.clear();
	await Promise.allSettled(entries.map(shutdownOne));
}

async function shutdownOne(entry: ManagedEntry): Promise<void> {
	entry.disposed = true;
	let exited = false;
	void entry.proc.exited.then(
		() => {
			exited = true;
		},
		() => {
			exited = true;
		},
	);
	try {
		entry.proc.kill();
	} catch (err) {
		logger.debug("graphify-watcher: SIGTERM failed", { cwd: entry.cwd, err });
	}
	await Promise.race([entry.proc.exited.catch(() => undefined), Bun.sleep(2_000)]);
	if (!exited) {
		try {
			entry.proc.kill("SIGKILL");
		} catch (err) {
			logger.debug("graphify-watcher: SIGKILL failed", { cwd: entry.cwd, err });
		}
		await Promise.race([entry.proc.exited.catch(() => undefined), Bun.sleep(500)]);
	}
	await unlinkPidFile(entry.pidFilePath);
}

// =============================================================================
// Test-only entry points
// =============================================================================

/** Test-only: clear in-memory state without touching processes or PID files. */
export function clearWatcherStateForTests(): void {
	watchers.clear();
	pendingTasks.clear();
	warnedUnknownEnv = false;
	restartBackoffMs = DEFAULT_RESTART_BACKOFF_MS;
}

/** Test-only: shrink the restart backoff so the retry loop runs in milliseconds. Pass `null` to restore. */
export function setRestartBackoffForTests(values: readonly number[] | null): void {
	restartBackoffMs = values ?? DEFAULT_RESTART_BACKOFF_MS;
}

/** Test-only: await all in-flight background tasks (PID writes, restart loops). */
export async function flushWatcherTasksForTests(): Promise<void> {
	while (pendingTasks.size > 0) {
		await Promise.allSettled([...pendingTasks]);
	}
}
