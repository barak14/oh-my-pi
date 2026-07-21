import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { makeExcluder, readEffectiveExcludes } from "./vscode-excludes";

describe("makeExcluder", () => {
	it("matches a bare directory and everything beneath it", () => {
		const ex = makeExcluder(["platforms/aosp"]);
		expect(ex("platforms/aosp")).toBe(true);
		expect(ex("platforms/aosp/frameworks/base.c")).toBe(true);
		expect(ex("platforms/desktop")).toBe(false);
		expect(ex("platforms/desktop/main.c")).toBe(false);
	});

	it("handles **/ spanning zero or more segments", () => {
		const ex = makeExcluder(["**/node_modules"]);
		expect(ex("node_modules")).toBe(true);
		expect(ex("packages/app/node_modules/react/index.js")).toBe(true);
		expect(ex("src/app.ts")).toBe(false);
	});

	it("keeps * within a single path segment", () => {
		const ex = makeExcluder(["*.log"]);
		expect(ex("debug.log")).toBe(true);
		expect(ex("logs/debug.log")).toBe(false); // no **/, so top-level only
		expect(makeExcluder(["**/*.log"])("logs/nested/debug.log")).toBe(true);
	});

	it("supports {a,b} alternation", () => {
		const ex = makeExcluder(["out/{aosp,fuchsia}"]);
		expect(ex("out/aosp/x")).toBe(true);
		expect(ex("out/fuchsia")).toBe(true);
		expect(ex("out/linux")).toBe(false);
	});

	it("excludes nothing when there are no globs", () => {
		expect(makeExcluder([])("anything")).toBe(false);
	});
});

describe("readEffectiveExcludes", () => {
	let root = "";

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-excludes-"));
	});
	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("reads files.exclude and merges it into search excludes", async () => {
		await fs.mkdir(path.join(root, ".vscode"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".vscode", "settings.json"),
			JSON.stringify({ "files.exclude": { "**/*.o": true }, "search.exclude": { dist: true } }),
		);
		const excludes = await readEffectiveExcludes(root);
		expect(excludes.files).toEqual(["**/*.o"]);
		expect(new Set(excludes.search)).toEqual(new Set(["**/*.o", "dist"]));
	});

	it("reads a root .code-workspace whose folders resolve to the root", async () => {
		await fs.writeFile(
			path.join(root, "demo.code-workspace"),
			JSON.stringify({ folders: [{ path: "." }], settings: { "files.exclude": { "platforms/aosp": true } } }),
		);
		const excludes = await readEffectiveExcludes(root);
		expect(excludes.files).toEqual(["platforms/aosp"]);
	});

	it("lets folder settings.json override the workspace file (false un-excludes)", async () => {
		await fs.writeFile(
			path.join(root, "demo.code-workspace"),
			JSON.stringify({ folders: [{ path: "." }], settings: { "files.exclude": { "build/aosp": true } } }),
		);
		await fs.mkdir(path.join(root, ".vscode"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".vscode", "settings.json"),
			JSON.stringify({ "files.exclude": { "build/aosp": false, "build/win": true } }),
		);
		const excludes = await readEffectiveExcludes(root);
		expect(excludes.files).toEqual(["build/win"]);
	});

	it("resolves a .code-workspace in the parent whose folder points at the root", async () => {
		const child = path.join(root, "app");
		await fs.mkdir(child, { recursive: true });
		await fs.writeFile(
			path.join(root, "monorepo.code-workspace"),
			JSON.stringify({ folders: [{ path: "app" }], settings: { "files.exclude": { "gen/**": true } } }),
		);
		const excludes = await readEffectiveExcludes(child);
		expect(excludes.files).toEqual(["gen/**"]);
	});

	it("returns empty when no config is present", async () => {
		expect(await readEffectiveExcludes(root)).toEqual({ files: [], search: [] });
	});
});
