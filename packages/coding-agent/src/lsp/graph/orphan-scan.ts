/**
 * Read-only enumeration of graphify-watch PID files and orphan
 * `graphify watch` processes. Used by `omp doctor` (R-A7-6) to surface
 * stale PID files and untracked watcher processes without changing
 * watcher lifecycle. Spawn / teardown / restart logic lives in
 * `./watcher.ts`.
 *
 * SPDX-License-Identifier: MIT
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as piUtils from "@oh-my-pi/pi-utils";

const { isEnoent } = piUtils;

/** Subset of {@link GraphifyWatchPidFile} required by the doctor scan. */
export interface PidFileContents {
	pid: number;
	cwd: string;
	started_at_iso?: string;
	graphify_path?: string;
}

/** One row per PID file under `getGraphifyWatchDir()`. */
export interface PidFileEntry {
	/** Absolute path to the PID file. */
	path: string;
	/** Parsed contents, or null if the file is malformed. */
	contents: PidFileContents | null;
}

/** One untracked `graphify watch` process discovered via `/proc`. */
export interface OrphanProcess {
	pid: number;
	/** Joined argv with spaces, suitable for human display. */
	cmdline: string;
}

/**
 * Liveness probe via signal 0. Mirrors `watcher.ts#isPidAlive` but
 * lives here so doctor doesn't pull the spawn machinery.
 */
export function isPidAlive(pid: number): boolean {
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

/** Returns true when `p` is statable (file or directory). */
export async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.stat(p);
		return true;
	} catch {
		return false;
	}
}

/**
 * Enumerate PID files in `getGraphifyWatchDir()`. Missing directory
 * yields an empty list (not an error — first session before any
 * watcher has run).
 */
export async function enumeratePidFiles(): Promise<PidFileEntry[]> {
	const dir = piUtils.getGraphifyWatchDir();
	let names: string[] = [];
	try {
		names = await fs.readdir(dir);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const out: PidFileEntry[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const full = path.join(dir, name);
		out.push({ path: full, contents: await readPidFileSafe(full) });
	}
	return out;
}

async function readPidFileSafe(p: string): Promise<PidFileContents | null> {
	try {
		const raw = (await Bun.file(p).json()) as unknown;
		if (
			typeof raw === "object" &&
			raw !== null &&
			typeof (raw as PidFileContents).pid === "number" &&
			typeof (raw as PidFileContents).cwd === "string"
		) {
			return raw as PidFileContents;
		}
		return null;
	} catch (err) {
		if (isEnoent(err)) return null;
		return null;
	}
}

/**
 * Scan `/proc` for live `graphify watch ...` processes whose PID is
 * not already tracked by a PID file. Returns an empty list on
 * non-Linux (no `/proc`).
 *
 * The cmdline match is `argv[0] basename === "graphify"` and
 * `argv[1] === "watch"` so we skip unrelated processes that happen
 * to mention "graphify" in args.
 */
export async function scanGraphifyWatchProcesses(tracked: ReadonlySet<number>): Promise<OrphanProcess[]> {
	if (!(await pathExists("/proc"))) return [];
	let entries: string[];
	try {
		entries = await fs.readdir("/proc");
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const results: OrphanProcess[] = [];
	for (const entry of entries) {
		const pid = Number(entry);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (tracked.has(pid)) continue;
		let raw: string;
		try {
			raw = await fs.readFile(`/proc/${pid}/cmdline`, "utf8");
		} catch {
			continue;
		}
		const argv = raw.split("\0").filter(s => s.length > 0);
		if (argv.length < 2) continue;
		const exeArg = argv[0];
		const subArg = argv[1];
		if (exeArg === undefined || subArg === undefined) continue;
		if (path.basename(exeArg) !== "graphify") continue;
		if (subArg !== "watch") continue;
		results.push({ pid, cmdline: argv.join(" ") });
	}
	return results;
}

/** True when a `/proc`-based scan is supported on this host. */
export async function procScanSupported(): Promise<boolean> {
	return pathExists("/proc");
}
