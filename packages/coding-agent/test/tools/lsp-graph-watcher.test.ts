import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as watcherModule from "@oh-my-pi/pi-coding-agent/lsp/graph/watcher";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";

type SpawnedGraphifyProc = watcherModule.SpawnedGraphifyProc;
type GraphifyWatchPidFile = watcherModule.GraphifyWatchPidFile;

const ENV_KEY = "OMP_GRAPHIFY_WATCH";

interface FakeProc {
	pid: number;
	exited: Promise<number>;
	resolveExit: (code: number) => void;
	killSignals: Array<number | NodeJS.Signals | undefined>;
	exitOnSigkill: boolean;
}

function makeFakeProc(opts?: {
	pid?: number;
	exitImmediately?: boolean;
	exitCode?: number;
	exitOnSigkill?: boolean;
}): FakeProc {
	const pid = opts?.pid ?? Math.floor(Math.random() * 1_000_000) + 100_000_000;
	const { promise, resolve } = Promise.withResolvers<number>();
	const exitOnSigkill = opts?.exitOnSigkill ?? false;
	const fake: FakeProc = {
		pid,
		exited: promise,
		killSignals: [],
		exitOnSigkill,
		resolveExit: code => resolve(code),
	};
	if (opts?.exitImmediately) {
		queueMicrotask(() => resolve(opts?.exitCode ?? 1));
	}
	return fake;
}

function asSpawned(fake: FakeProc): SpawnedGraphifyProc {
	return {
		pid: fake.pid,
		exited: fake.exited,
		kill: (signal?: number | NodeJS.Signals): void => {
			fake.killSignals.push(signal);
			if (signal === "SIGKILL") {
				if (fake.exitOnSigkill) fake.resolveExit(137);
			} else if (!fake.exitOnSigkill) {
				// SIGTERM (default) → resolve exit unless we're testing the SIGKILL fallback path.
				fake.resolveExit(143);
			}
		},
	};
}

function setEnvMode(value: string | null): void {
	if (value === null) delete process.env[ENV_KEY];
	else process.env[ENV_KEY] = value;
}

describe("ensureGraphifyWatcher", () => {
	let tmp: TempDir;
	let pidDir: string;
	let originalEnv: string | undefined;

	beforeEach(async () => {
		tmp = TempDir.createSync("@omp-graphify-watch-");
		pidDir = path.join(tmp.path(), "pid");
		await fs.mkdir(pidDir, { recursive: true });
		originalEnv = process.env[ENV_KEY];
		setEnvMode(null);
		watcherModule.clearWatcherStateForTests();
		watcherModule.setRestartBackoffForTests([1, 1, 1]);
		vi.spyOn(piUtils, "getGraphifyWatchDir").mockReturnValue(pidDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		watcherModule.clearWatcherStateForTests();
		if (originalEnv === undefined) delete process.env[ENV_KEY];
		else process.env[ENV_KEY] = originalEnv;
		await tmp.remove();
	});

	async function writeGraph(): Promise<string> {
		const cwd = path.join(tmp.path(), "proj");
		await fs.mkdir(path.join(cwd, "graphify-out"), { recursive: true });
		await Bun.write(path.join(cwd, "graphify-out", "graph.json"), "{}");
		return cwd;
	}

	function pidPathFor(cwd: string): string {
		const encoded = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
		return path.join(pidDir, `${encoded}.json`);
	}

	it("happy path: spawns and writes PID file when graphify and graph.json present", async () => {
		const cwd = await writeGraph();
		const proc = makeFakeProc({ pid: 4242 });
		vi.spyOn(piUtils, "$which").mockReturnValue("/usr/local/bin/graphify");
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch").mockReturnValue(asSpawned(proc));

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status.kind).toBe("managed");
		if (status.kind !== "managed") throw new Error("unreachable");
		expect(status.pid).toBe(4242);
		expect(status.cwd).toBe(cwd);
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(spawnSpy.mock.calls[0]).toEqual(["/usr/local/bin/graphify", cwd]);

		const written = (await Bun.file(pidPathFor(cwd)).json()) as GraphifyWatchPidFile;
		expect(written.pid).toBe(4242);
		expect(written.cwd).toBe(cwd);
		expect(written.graphify_path).toBe("/usr/local/bin/graphify");

		// Cleanup: resolve exited so the exit-watch promise drains.
		proc.resolveExit(0);
	});

	it("returns unavailable when graphify is not on PATH", async () => {
		const cwd = await writeGraph();
		vi.spyOn(piUtils, "$which").mockReturnValue(null);
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch");

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status).toEqual({ kind: "unavailable", reason: "graphify not on PATH" });
		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it("returns unavailable when graph.json is missing under auto", async () => {
		const cwd = path.join(tmp.path(), "no-graph");
		await fs.mkdir(cwd, { recursive: true });
		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch");

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status).toEqual({ kind: "unavailable", reason: "graphify-out/graph.json not present" });
		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it("returns disabled and skips all work when OMP_GRAPHIFY_WATCH=never", async () => {
		setEnvMode("never");
		const cwd = await writeGraph();
		const whichSpy = vi.spyOn(piUtils, "$which");
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch");

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status).toEqual({ kind: "disabled", reason: "OMP_GRAPHIFY_WATCH=never" });
		expect(whichSpy).not.toHaveBeenCalled();
		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it("OMP_GRAPHIFY_WATCH=always spawns even when graph.json is missing", async () => {
		setEnvMode("always");
		const cwd = path.join(tmp.path(), "no-graph-yet");
		await fs.mkdir(cwd, { recursive: true });
		const proc = makeFakeProc({ pid: 9001 });
		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch").mockReturnValue(asSpawned(proc));

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status.kind).toBe("managed");
		expect(spawnSpy).toHaveBeenCalledTimes(1);

		proc.resolveExit(0);
	});

	it("reclaims a stale PID file (recorded PID dead) and spawns fresh", async () => {
		const cwd = await writeGraph();
		// Spawn a quick child and wait for it to exit; reuse its PID as the dead pid.
		const dead = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await dead.exited;
		const deadPid = dead.pid;
		const pidPath = pidPathFor(cwd);
		await Bun.write(
			pidPath,
			JSON.stringify({
				pid: deadPid,
				cwd,
				started_at_iso: new Date().toISOString(),
				graphify_path: "/old/graphify",
			}),
		);

		const proc = makeFakeProc({ pid: 12345 });
		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch").mockReturnValue(asSpawned(proc));

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status.kind).toBe("managed");
		if (status.kind !== "managed") throw new Error("unreachable");
		expect(status.pid).toBe(12345);
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		const written = (await Bun.file(pidPath).json()) as GraphifyWatchPidFile;
		expect(written.pid).toBe(12345);

		proc.resolveExit(0);
	});

	it("treats a live PID file as external and skips spawning", async () => {
		const cwd = await writeGraph();
		const livePid = process.pid; // Always alive throughout this test.
		await Bun.write(
			pidPathFor(cwd),
			JSON.stringify({
				pid: livePid,
				cwd,
				started_at_iso: new Date().toISOString(),
				graphify_path: "/some/graphify",
			}),
		);

		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch");

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status).toEqual({ kind: "external", pid: livePid, cwd });
		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it("retries up to 3 times on immediate exit, then marks disabled", async () => {
		const cwd = await writeGraph();
		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		const procs: FakeProc[] = [];
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch").mockImplementation(() => {
			const p = makeFakeProc({ exitImmediately: true, exitCode: 1 });
			procs.push(p);
			return asSpawned(p);
		});

		const status = await watcherModule.ensureGraphifyWatcher(cwd);
		expect(status.kind).toBe("managed");

		// Drain the restart loop: 1 initial + 3 retries = 4 spawns total, then disabled.
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			await watcherModule.flushWatcherTasksForTests();
			const next = await watcherModule.ensureGraphifyWatcher(cwd);
			if (next.kind === "disabled") break;
			await Bun.sleep(5);
		}

		expect(spawnSpy).toHaveBeenCalledTimes(4);
		const final = await watcherModule.ensureGraphifyWatcher(cwd);
		expect(final).toEqual({ kind: "disabled", reason: "crashed-out-of-retries" });
	});

	it("idempotent within a session: second call reuses the managed status", async () => {
		const cwd = await writeGraph();
		const proc = makeFakeProc({ pid: 7777 });
		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		const spawnSpy = vi.spyOn(watcherModule, "spawnGraphifyWatch").mockReturnValue(asSpawned(proc));

		const a = await watcherModule.ensureGraphifyWatcher(cwd);
		const b = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(a.kind).toBe("managed");
		expect(b).toEqual(a);
		expect(spawnSpy).toHaveBeenCalledTimes(1);

		proc.resolveExit(0);
	});

	it("spawn-throws path returns unavailable and writes no PID file", async () => {
		const cwd = await writeGraph();
		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		vi.spyOn(watcherModule, "spawnGraphifyWatch").mockImplementation(() => {
			throw new Error("ENOENT: graphify gone");
		});

		const status = await watcherModule.ensureGraphifyWatcher(cwd);

		expect(status.kind).toBe("unavailable");
		if (status.kind !== "unavailable") throw new Error("unreachable");
		expect(status.reason).toContain("graphify spawn failed");
		expect(status.reason).toContain("ENOENT");
		await expect(Bun.file(pidPathFor(cwd)).exists()).resolves.toBe(false);
	});
});

describe("shutdownAllWatchers", () => {
	let tmp: TempDir;
	let pidDir: string;
	let originalEnv: string | undefined;

	beforeEach(async () => {
		tmp = TempDir.createSync("@omp-graphify-watch-shutdown-");
		pidDir = path.join(tmp.path(), "pid");
		await fs.mkdir(pidDir, { recursive: true });
		originalEnv = process.env[ENV_KEY];
		setEnvMode(null);
		watcherModule.clearWatcherStateForTests();
		watcherModule.setRestartBackoffForTests([1, 1, 1]);
		vi.spyOn(piUtils, "getGraphifyWatchDir").mockReturnValue(pidDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		watcherModule.clearWatcherStateForTests();
		if (originalEnv === undefined) delete process.env[ENV_KEY];
		else process.env[ENV_KEY] = originalEnv;
		await tmp.remove();
	});

	it("sends SIGTERM, then SIGKILL when the watcher ignores SIGTERM, then removes the PID file", async () => {
		const cwd = path.join(tmp.path(), "proj");
		await fs.mkdir(path.join(cwd, "graphify-out"), { recursive: true });
		await Bun.write(path.join(cwd, "graphify-out", "graph.json"), "{}");

		const stubborn = makeFakeProc({ pid: 5555, exitOnSigkill: true });
		vi.spyOn(piUtils, "$which").mockReturnValue("/bin/graphify");
		vi.spyOn(watcherModule, "spawnGraphifyWatch").mockReturnValue(asSpawned(stubborn));
		// Make the 2-second wait collapse so the test isn't slow.
		const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(() => Promise.resolve());

		const status = await watcherModule.ensureGraphifyWatcher(cwd);
		expect(status.kind).toBe("managed");

		const encoded = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
		const pidPath = path.join(pidDir, `${encoded}.json`);
		await expect(Bun.file(pidPath).exists()).resolves.toBe(true);

		await watcherModule.shutdownAllWatchers();

		// Both SIGTERM (default kill()) and SIGKILL fallback should fire.
		expect(stubborn.killSignals[0]).toBeUndefined();
		expect(stubborn.killSignals).toContain("SIGKILL");
		expect(sleepSpy).toHaveBeenCalled();
		await expect(Bun.file(pidPath).exists()).resolves.toBe(false);
	});
});
