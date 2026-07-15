import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as aospDetect from "@oh-my-pi/pi-coding-agent/lsp/protocol/aosp-detect";
import { _resetCompileCommandsCacheForTests } from "@oh-my-pi/pi-coding-agent/lsp/protocol/clangd/compdb";
import { checkCompdbStatus } from "@oh-my-pi/pi-coding-agent/lsp/protocol/clangd/compdb-status";

let root: string;

beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-compdb-status-"));
});

afterEach(() => {
	_resetCompileCommandsCacheForTests();
	vi.restoreAllMocks();
});

describe("checkCompdbStatus", () => {
	it('returns "ok" when compdb covers the file', async () => {
		const dir = await fs.mkdtemp(path.join(root, "ok-"));
		const file = path.join(dir, "src", "foo.c");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, "// foo\n");
		const compdb = path.join(dir, "compile_commands.json");
		await Bun.write(compdb, JSON.stringify([{ directory: dir, file }]));

		const r = await checkCompdbStatus(dir, file);
		expect(r.status).toBe("ok");
		if (r.status === "ok") expect(r.compdbPath).toBe(compdb);
	});

	it('returns "file-not-covered" with version-aware recipe when compdb exists but lacks the file', async () => {
		const dir = await fs.mkdtemp(path.join(root, "uncovered-"));
		const compdb = path.join(dir, "compile_commands.json");
		await Bun.write(compdb, JSON.stringify([{ directory: dir, file: path.join(dir, "src", "other.c") }]));

		const detectSpy = vi.spyOn(aospDetect, "detectAospVersion").mockResolvedValue({
			apiLevel: 30,
			major: 11,
			raw: "30",
			supportsSoongGenCompdb: true,
			sourcePath: "fake",
		});
		const recipeSpy = vi.spyOn(aospDetect, "compdbRecipeForVersion");

		const r = await checkCompdbStatus(dir, path.join(dir, "src", "missing.c"));
		expect(r.status).toBe("file-not-covered");
		if (r.status === "file-not-covered") {
			expect(r.compdbPath).toBe(compdb);
			expect(r.version.apiLevel).toBe(30);
			// Recipe text matches what compdbRecipeForVersion returns for that version.
			const expected = recipeSpy.mock.results[0]?.value;
			expect(r.recipe).toBe(expected as string);
		}
		expect(detectSpy).toHaveBeenCalledTimes(1);
	});

	it('returns "compdb-missing" with version-aware recipe when no compdb exists', async () => {
		const dir = await fs.mkdtemp(path.join(root, "no-compdb-"));
		const detectSpy = vi.spyOn(aospDetect, "detectAospVersion").mockResolvedValue({
			apiLevel: 28,
			major: 9,
			raw: "28",
			supportsSoongGenCompdb: false,
			sourcePath: "fake",
		});
		const r = await checkCompdbStatus(dir, path.join(dir, "src", "foo.c"));
		expect(r.status).toBe("compdb-missing");
		if (r.status === "compdb-missing") {
			expect(r.version.apiLevel).toBe(28);
			expect(r.recipe.length).toBeGreaterThan(0);
		}
		expect(detectSpy).toHaveBeenCalled();
	});

	it("does not call detectAospVersion when the compdb covers the file", async () => {
		const dir = await fs.mkdtemp(path.join(root, "ok2-"));
		const file = path.join(dir, "src", "foo.c");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, "");
		await Bun.write(path.join(dir, "compile_commands.json"), JSON.stringify([{ directory: dir, file }]));

		const detectSpy = vi.spyOn(aospDetect, "detectAospVersion");
		const r = await checkCompdbStatus(dir, file);
		expect(r.status).toBe("ok");
		expect(detectSpy).not.toHaveBeenCalled();
	});

	it("relative file paths resolve against the workspace root", async () => {
		const dir = await fs.mkdtemp(path.join(root, "rel-"));
		const abs = path.join(dir, "src", "foo.c");
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await Bun.write(abs, "");
		await Bun.write(path.join(dir, "compile_commands.json"), JSON.stringify([{ directory: dir, file: abs }]));
		const r = await checkCompdbStatus(dir, "src/foo.c");
		expect(r.status).toBe("ok");
	});

	it("recipe text matches compdbRecipeForVersion for the detected version", async () => {
		const dir = await fs.mkdtemp(path.join(root, "recipe-"));
		// No compdb → triggers the missing branch.
		const fakeVersion: aospDetect.AospVersion = {
			apiLevel: 33,
			major: 13,
			raw: "33",
			supportsSoongGenCompdb: true,
			sourcePath: "fake",
		};
		vi.spyOn(aospDetect, "detectAospVersion").mockResolvedValue(fakeVersion);
		const r = await checkCompdbStatus(dir, "src/x.c");
		expect(r.status).toBe("compdb-missing");
		if (r.status === "compdb-missing") {
			expect(r.recipe).toBe(aospDetect.compdbRecipeForVersion(fakeVersion));
		}
	});
});
