import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as doctor from "@oh-my-pi/pi-coding-agent/extensibility/plugins/doctor";
import type { DoctorCheck } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import * as orphanScan from "@oh-my-pi/pi-coding-agent/lsp/graph/orphan-scan";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";

// Helper: pull rows whose name starts with the graphify-watch namespace so we
// can assert against just the new check while ignoring unrelated doctor output.
function graphifyRows(checks: DoctorCheck[]): DoctorCheck[] {
	return checks.filter(c => c.name === "graphify-watch" || c.name.startsWith("graphify-watch:"));
}

describe("runGraphifyWatchersCheck", () => {
	let tmp: TempDir;
	let pidDir: string;

	beforeEach(async () => {
		tmp = TempDir.createSync("@omp-doctor-graphify-");
		pidDir = path.join(tmp.path(), "pid");
		await fs.mkdir(pidDir, { recursive: true });
		vi.spyOn(piUtils, "getGraphifyWatchDir").mockReturnValue(pidDir);
		// Default: pretend we're on Linux so the orphan-scan branch is exercised
		// deterministically. Individual tests can override.
		vi.spyOn(orphanScan, "procScanSupported").mockResolvedValue(true);
		vi.spyOn(orphanScan, "scanGraphifyWatchProcesses").mockResolvedValue([]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await tmp.remove();
	});

	async function writePidFile(name: string, contents: object): Promise<string> {
		const full = path.join(pidDir, `${name}.json`);
		await Bun.write(full, JSON.stringify(contents));
		return full;
	}

	it("empty PID dir + no orphans → single ok row", async () => {
		const rows = graphifyRows(await doctor.runGraphifyWatchersCheck());
		expect(rows).toHaveLength(1);
		expect(rows[0]).toEqual({
			name: "graphify-watch",
			status: "ok",
			message: "No graphify watchers managed or orphaned.",
		});
	});

	it("PID file with live process and existing cwd → ok row", async () => {
		const cwd = tmp.path(); // exists
		const livePid = 4242;
		await writePidFile("project", {
			pid: livePid,
			cwd,
			started_at_iso: new Date().toISOString(),
			graphify_path: "/usr/local/bin/graphify",
		});
		vi.spyOn(process, "kill").mockImplementation(((pid: number, _sig?: number | string) => {
			if (pid === livePid) return true;
			const err = new Error("ESRCH") as NodeJS.ErrnoException;
			err.code = "ESRCH";
			throw err;
		}) as typeof process.kill);

		const rows = graphifyRows(await doctor.runGraphifyWatchersCheck());
		expect(rows).toHaveLength(1);
		expect(rows[0]?.name).toBe(`graphify-watch:tracked:${livePid}`);
		expect(rows[0]?.status).toBe("ok");
		expect(rows[0]?.message).toContain(`pid ${livePid}`);
		expect(rows[0]?.message).toContain(cwd);
	});

	it("PID file with dead PID → warning with reclaim hint", async () => {
		const deadPid = 99887766;
		const pidPath = await writePidFile("dead", {
			pid: deadPid,
			cwd: tmp.path(),
			started_at_iso: new Date().toISOString(),
			graphify_path: "/usr/local/bin/graphify",
		});
		vi.spyOn(process, "kill").mockImplementation(((_pid: number, _sig?: number | string) => {
			const err = new Error("ESRCH") as NodeJS.ErrnoException;
			err.code = "ESRCH";
			throw err;
		}) as typeof process.kill);

		const rows = graphifyRows(await doctor.runGraphifyWatchersCheck());
		expect(rows).toHaveLength(1);
		const row = rows[0];
		expect(row?.name).toBe(`graphify-watch:stale:${deadPid}`);
		expect(row?.status).toBe("warning");
		expect(row?.message).toContain("Stale PID file");
		expect(row?.message).toContain(pidPath);
		expect(row?.message).toContain("OMP reclaims orphaned slots on next session start");
		expect(row?.message).toContain(`rm ${pidPath}`);
	});

	it("PID file with live PID but cwd missing → warning with kill recipe", async () => {
		const livePid = 5555;
		const missingCwd = path.join(tmp.path(), "does-not-exist");
		const pidPath = await writePidFile("ghost", {
			pid: livePid,
			cwd: missingCwd,
			started_at_iso: new Date().toISOString(),
			graphify_path: "/usr/local/bin/graphify",
		});
		vi.spyOn(process, "kill").mockImplementation(((pid: number, _sig?: number | string) => {
			if (pid === livePid) return true;
			const err = new Error("ESRCH") as NodeJS.ErrnoException;
			err.code = "ESRCH";
			throw err;
		}) as typeof process.kill);

		const rows = graphifyRows(await doctor.runGraphifyWatchersCheck());
		expect(rows).toHaveLength(1);
		const row = rows[0];
		expect(row?.name).toBe(`graphify-watch:cwd-missing:${livePid}`);
		expect(row?.status).toBe("warning");
		expect(row?.message).toContain("cwd");
		expect(row?.message).toContain(missingCwd);
		expect(row?.message).toContain(`kill ${livePid}`);
		expect(row?.message).toContain(`rm ${pidPath}`);
	});

	it("process scan finds untracked graphify watch → warning with kill recipe", async () => {
		// Empty PID dir; orphan returned by the (mocked) /proc scan.
		(orphanScan.scanGraphifyWatchProcesses as unknown as ReturnType<typeof vi.fn>).mockReset();
		vi.spyOn(orphanScan, "scanGraphifyWatchProcesses").mockResolvedValue([
			{ pid: 31415, cmdline: "graphify watch /home/user/proj" },
		]);

		const rows = graphifyRows(await doctor.runGraphifyWatchersCheck());
		expect(rows).toHaveLength(1);
		const row = rows[0];
		expect(row?.name).toBe("graphify-watch:orphan:31415");
		expect(row?.status).toBe("warning");
		expect(row?.message).toContain("Untracked graphify watch process pid 31415");
		expect(row?.message).toContain("graphify watch /home/user/proj");
		expect(row?.message).toContain("kill 31415");
	});

	it("non-Linux host → process scan skipped with informational ok row", async () => {
		(orphanScan.procScanSupported as unknown as ReturnType<typeof vi.fn>).mockReset();
		vi.spyOn(orphanScan, "procScanSupported").mockResolvedValue(false);
		const scanSpy = orphanScan.scanGraphifyWatchProcesses as unknown as ReturnType<typeof vi.fn>;

		const rows = graphifyRows(await doctor.runGraphifyWatchersCheck());

		expect(scanSpy).not.toHaveBeenCalled();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.name).toBe("graphify-watch:process-scan");
		expect(rows[0]?.status).toBe("ok");
		expect(rows[0]?.message).toContain("Process scan unsupported");
	});

	it("does not spawn graphify or call process.kill on signals other than 0", async () => {
		const killSpy = vi
			.spyOn(process, "kill")
			.mockImplementation(((_pid: number, _sig?: number | string) => true) as typeof process.kill);
		const spawnSpy = vi.spyOn(Bun, "spawn");

		await writePidFile("a", { pid: 1234, cwd: tmp.path(), started_at_iso: "x", graphify_path: "/g" });
		await doctor.runGraphifyWatchersCheck();

		expect(spawnSpy).not.toHaveBeenCalled();
		for (const call of killSpy.mock.calls) {
			expect(call[1]).toBe(0);
		}
	});
});
