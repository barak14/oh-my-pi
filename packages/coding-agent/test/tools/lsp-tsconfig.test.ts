/**
 * Tests for the tsconfig discovery helpers consumed by Phase 2
 * `call_sites_with_arg`. Each `it` defends one observable contract on
 * the helpers' return values; no internal-call assertions, no mocks.
 *
 * Fixtures are real on-disk tsconfigs under per-test mkdtemp dirs so the
 * TS compiler's `readDirectory` host actually populates `parsed.fileNames`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findCoveringTsconfigs, findNearestTsconfig, findRootTsconfigsForWorkspace } from "../../src/lsp/tsconfig";

let tmp: string;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lsp-tsconfig-"));
});

afterEach(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

async function writeFile(rel: string, contents: string): Promise<string> {
	const abs = path.join(tmp, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, contents);
	return abs;
}

async function writeTsconfig(rel: string, json: object): Promise<string> {
	return writeFile(rel, JSON.stringify(json));
}

function samePath(a: string, b: string): boolean {
	return path.resolve(a) === path.resolve(b);
}

describe("findNearestTsconfig", () => {
	it("returns the tsconfig.json sitting next to the file", async () => {
		const cfg = await writeTsconfig("tsconfig.json", { include: ["**/*.ts"] });
		const file = await writeFile("a.ts", "// a\n");
		const found = await findNearestTsconfig(file);
		expect(found).not.toBeNull();
		expect(samePath(found ?? "", cfg)).toBe(true);
	});

	it("walks upward from a nested file to the ancestor tsconfig.json", async () => {
		const cfg = await writeTsconfig("tsconfig.json", { include: ["**/*.ts"] });
		const file = await writeFile("src/deep/nested/leaf.ts", "// leaf\n");
		const found = await findNearestTsconfig(file);
		expect(found).not.toBeNull();
		expect(samePath(found ?? "", cfg)).toBe(true);
	});

	it("prefers the nearest tsconfig over an ancestor when both exist", async () => {
		await writeTsconfig("tsconfig.json", { include: ["**/*.ts"] });
		const inner = await writeTsconfig("packages/inner/tsconfig.json", {
			include: ["src/**/*.ts"],
		});
		const file = await writeFile("packages/inner/src/leaf.ts", "// leaf\n");
		const found = await findNearestTsconfig(file);
		expect(found).not.toBeNull();
		expect(samePath(found ?? "", inner)).toBe(true);
	});

	it("returns null when no tsconfig.json exists anywhere up the tree", async () => {
		// tmp lives under os.tmpdir() — no tsconfig.json in those ancestors.
		const file = await writeFile("only/here/leaf.ts", "// leaf\n");
		const found = await findNearestTsconfig(file);
		expect(found).toBeNull();
	});
});

describe("findRootTsconfigsForWorkspace", () => {
	it("lists every tsconfig*.json with the canonical name first", async () => {
		const main = await writeTsconfig("tsconfig.json", {});
		const client = await writeTsconfig("tsconfig.client.json", {});
		const test = await writeTsconfig("tsconfig.test.json", {});
		const found = await findRootTsconfigsForWorkspace(tmp);
		expect(found.map(p => path.basename(p))).toEqual(["tsconfig.json", "tsconfig.client.json", "tsconfig.test.json"]);
		expect(samePath(found[0] ?? "", main)).toBe(true);
		expect(samePath(found[1] ?? "", client)).toBe(true);
		expect(samePath(found[2] ?? "", test)).toBe(true);
	});

	it("excludes tsconfig.tsbuildinfo build artifacts", async () => {
		await writeTsconfig("tsconfig.json", {});
		await writeFile("tsconfig.tsbuildinfo", "{}");
		const found = await findRootTsconfigsForWorkspace(tmp);
		expect(found.map(p => path.basename(p))).toEqual(["tsconfig.json"]);
	});

	it("ignores non-matching files and subdirectories", async () => {
		await writeTsconfig("tsconfig.json", {});
		await writeFile("package.json", "{}");
		await writeFile("readme.md", "# hi\n");
		await writeTsconfig("nested/tsconfig.json", {});
		const found = await findRootTsconfigsForWorkspace(tmp);
		expect(found).toHaveLength(1);
		expect(path.basename(found[0] ?? "")).toBe("tsconfig.json");
	});

	it("returns an empty list when the workspace root does not exist", async () => {
		const missing = path.join(tmp, "does-not-exist");
		const found = await findRootTsconfigsForWorkspace(missing);
		expect(found).toEqual([]);
	});
});

describe("findCoveringTsconfigs", () => {
	it("returns the tsconfig whose include[] glob covers the file", async () => {
		const cfg = await writeTsconfig("tsconfig.json", {
			include: ["src/**/*.ts"],
		});
		const file = await writeFile("src/foo.ts", "// foo\n");
		const found = await findCoveringTsconfigs(file, tmp);
		expect(found).toHaveLength(1);
		expect(samePath(found[0] ?? "", cfg)).toBe(true);
	});

	it("returns an empty list when no tsconfig include covers the file", async () => {
		await writeTsconfig("tsconfig.json", { include: ["src/**/*.ts"] });
		const file = await writeFile("lib/outside.ts", "// outside\n");
		const found = await findCoveringTsconfigs(file, tmp);
		expect(found).toEqual([]);
	});

	it("returns every tsconfig that covers an ambiguous file", async () => {
		const main = await writeTsconfig("tsconfig.json", {
			include: ["src/**/*.ts"],
		});
		const test = await writeTsconfig("tsconfig.test.json", {
			include: ["src/**/*.ts"],
		});
		const file = await writeFile("src/shared.ts", "// shared\n");
		const found = await findCoveringTsconfigs(file, tmp);
		expect(found).toHaveLength(2);
		const basenames = found.map(p => path.basename(p));
		expect(basenames).toEqual(["tsconfig.json", "tsconfig.test.json"]);
		expect(samePath(found[0] ?? "", main)).toBe(true);
		expect(samePath(found[1] ?? "", test)).toBe(true);
	});

	it("matches files referenced via the explicit files[] list", async () => {
		const cfg = await writeTsconfig("tsconfig.json", { files: ["main.ts"] });
		const file = await writeFile("main.ts", "// main\n");
		const found = await findCoveringTsconfigs(file, tmp);
		expect(found).toHaveLength(1);
		expect(samePath(found[0] ?? "", cfg)).toBe(true);
	});

	it("returns an empty list when the workspace has no tsconfigs", async () => {
		const file = await writeFile("src/foo.ts", "// foo\n");
		const found = await findCoveringTsconfigs(file, tmp);
		expect(found).toEqual([]);
	});

	it("treats malformed tsconfigs as non-covering instead of throwing", async () => {
		await writeFile("tsconfig.json", "{ this is not json");
		await writeTsconfig("tsconfig.client.json", {
			include: ["src/**/*.ts"],
		});
		const file = await writeFile("src/foo.ts", "// foo\n");
		const found = await findCoveringTsconfigs(file, tmp);
		expect(found).toHaveLength(1);
		expect(path.basename(found[0] ?? "")).toBe("tsconfig.client.json");
	});
});
