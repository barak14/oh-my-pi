import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { checkStaleness } from "@oh-my-pi/pi-coding-agent/lsp/graph/staleness";
import * as gitModule from "@oh-my-pi/pi-coding-agent/utils/git";
import { TempDir } from "@oh-my-pi/pi-utils";

async function writeManifest(tmp: TempDir, mtimeMs?: number): Promise<string> {
	const manifestPath = path.join(tmp.path(), "graphify-out", "manifest.json");
	await fs.mkdir(path.dirname(manifestPath), { recursive: true });
	await Bun.write(manifestPath, JSON.stringify({}));
	if (mtimeMs !== undefined) {
		const t = new Date(mtimeMs);
		await fs.utimes(manifestPath, t, t);
	}
	return manifestPath;
}

async function writeFile(tmp: TempDir, rel: string, mtimeMs?: number): Promise<void> {
	const abs = path.join(tmp.path(), rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, "// content\n");
	if (mtimeMs !== undefined) {
		const t = new Date(mtimeMs);
		await fs.utimes(abs, t, t);
	}
}

// `gitModule.status` is `Object.assign(fn, { summary, parse })`; vi requires
// the full intersection type, so cast through unknown to provide a stub fn.
type StatusFn = typeof gitModule.status;
function spyStatus(impl: (cwd: string) => Promise<string>): void {
	vi.spyOn(gitModule, "status").mockImplementation(impl as unknown as StatusFn);
}

function mockStatus(text: string): void {
	spyStatus(async () => text);
}

function mockStatusThrows(message: string): void {
	spyStatus(async () => {
		throw new Error(message);
	});
}

describe("checkStaleness", () => {
	let tmp: TempDir;

	beforeEach(() => {
		tmp = TempDir.createSync("@omp-graph-staleness-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await tmp.remove();
	});

	it("returns fresh on a clean tree", async () => {
		await writeManifest(tmp);
		mockStatus("");
		const result = await checkStaleness(tmp.path());
		expect(result).toEqual({ kind: "fresh" });
	});

	it("flags a modified code file with mtime > manifest", async () => {
		const manifestMtime = Date.now() - 60_000;
		await writeManifest(tmp, manifestMtime);
		await writeFile(tmp, "src/foo.ts", manifestMtime + 30_000);
		mockStatus(" M src/foo.ts\n");
		const result = await checkStaleness(tmp.path());
		expect(result.kind).toBe("uncommitted-edits");
		if (result.kind !== "uncommitted-edits") throw new Error("unreachable");
		expect(result.changedFiles).toEqual(["src/foo.ts"]);
		expect(result.truncated).toBe(false);
		expect(result.hint).toContain("Graph reflects last commit");
	});

	it("includes untracked code files regardless of mtime", async () => {
		const manifestMtime = Date.now();
		await writeManifest(tmp, manifestMtime);
		// Untracked file with mtime <= manifest still counts.
		await writeFile(tmp, "src/new.ts", manifestMtime - 60_000);
		mockStatus("?? src/new.ts\n");
		const result = await checkStaleness(tmp.path());
		expect(result.kind).toBe("uncommitted-edits");
		if (result.kind !== "uncommitted-edits") throw new Error("unreachable");
		expect(result.changedFiles).toEqual(["src/new.ts"]);
	});

	it("ignores non-code file changes", async () => {
		await writeManifest(tmp);
		await writeFile(tmp, "README.md", Date.now() + 60_000);
		mockStatus(" M README.md\n");
		const result = await checkStaleness(tmp.path());
		expect(result).toEqual({ kind: "fresh" });
	});

	it("ignores tracked code edits whose mtime is <= manifest", async () => {
		const manifestMtime = Date.now();
		await writeManifest(tmp, manifestMtime);
		await writeFile(tmp, "src/foo.ts", manifestMtime - 60_000);
		mockStatus(" M src/foo.ts\n");
		const result = await checkStaleness(tmp.path());
		expect(result).toEqual({ kind: "fresh" });
	});

	it("truncates changedFiles at 10 and reports the overflow in the hint", async () => {
		const manifestMtime = Date.now() - 120_000;
		await writeManifest(tmp, manifestMtime);
		const lines: string[] = [];
		for (let i = 0; i < 13; i++) {
			const rel = `src/f${i}.ts`;
			await writeFile(tmp, rel, manifestMtime + 60_000);
			lines.push(` M ${rel}`);
		}
		mockStatus(`${lines.join("\n")}\n`);
		const result = await checkStaleness(tmp.path());
		expect(result.kind).toBe("uncommitted-edits");
		if (result.kind !== "uncommitted-edits") throw new Error("unreachable");
		expect(result.truncated).toBe(true);
		expect(result.changedFiles).toHaveLength(10);
		expect(result.hint).toContain("...and 3 more");
	});

	it("returns unknown when manifest is missing", async () => {
		mockStatus("");
		const result = await checkStaleness(tmp.path());
		expect(result).toEqual({
			kind: "unknown",
			reason: "graphify-out/manifest.json missing",
		});
	});

	it("returns unknown when git status throws", async () => {
		await writeManifest(tmp);
		mockStatusThrows("fatal: not a git repository");
		const result = await checkStaleness(tmp.path());
		expect(result.kind).toBe("unknown");
		if (result.kind !== "unknown") throw new Error("unreachable");
		expect(result.reason).toContain("git status failed");
		expect(result.reason).toContain("not a git repository");
	});

	it("emits both old and new path for renames", async () => {
		const manifestMtime = Date.now() - 60_000;
		await writeManifest(tmp, manifestMtime);
		// Old path is gone (rename); new path is present and edited after manifest.
		await writeFile(tmp, "src/new.ts", manifestMtime + 30_000);
		mockStatus("R  src/old.ts -> src/new.ts\n");
		const result = await checkStaleness(tmp.path());
		expect(result.kind).toBe("uncommitted-edits");
		if (result.kind !== "uncommitted-edits") throw new Error("unreachable");
		// old.ts is missing on disk → skipped via ENOENT; new.ts is included.
		expect(result.changedFiles).toEqual(["src/new.ts"]);
	});
});
