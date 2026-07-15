import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	_resetCompileCommandsCacheForTests,
	findCompileCommandsPath,
	findIncludingTUs,
	loadCompileCommandsIndex,
	parseClangdCompilationDatabase,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/clangd/compdb";

let root: string;

beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-clangd-compdb-"));
});

afterEach(() => {
	_resetCompileCommandsCacheForTests();
});

// --- findCompileCommandsPath -----------------------------------------------

describe("findCompileCommandsPath", () => {
	it("finds compile_commands.json at the workspace root", async () => {
		const dir = await fs.mkdtemp(path.join(root, "ws-"));
		const target = path.join(dir, "compile_commands.json");
		await Bun.write(target, "[]");
		expect(await findCompileCommandsPath(dir)).toBe(target);
	});

	it("finds compile_commands.json under build/ when the root has none", async () => {
		const dir = await fs.mkdtemp(path.join(root, "ws-"));
		await fs.mkdir(path.join(dir, "build"));
		const target = path.join(dir, "build", "compile_commands.json");
		await Bun.write(target, "[]");
		expect(await findCompileCommandsPath(dir)).toBe(target);
	});

	it("prefers root over build/", async () => {
		const dir = await fs.mkdtemp(path.join(root, "ws-"));
		await fs.mkdir(path.join(dir, "build"));
		const rootDb = path.join(dir, "compile_commands.json");
		await Bun.write(rootDb, "[]");
		await Bun.write(path.join(dir, "build", "compile_commands.json"), "[]");
		expect(await findCompileCommandsPath(dir)).toBe(rootDb);
	});

	it("returns null when no compile_commands.json exists", async () => {
		const dir = await fs.mkdtemp(path.join(root, "ws-"));
		expect(await findCompileCommandsPath(dir)).toBeNull();
	});

	it("honours .clangd CompilationDatabase directive over default search", async () => {
		const dir = await fs.mkdtemp(path.join(root, "ws-"));
		await fs.mkdir(path.join(dir, "build"));
		await fs.mkdir(path.join(dir, "build", "i86"));
		await Bun.write(path.join(dir, "build", "compile_commands.json"), "[]");
		const variantDb = path.join(dir, "build", "i86", "compile_commands.json");
		await Bun.write(variantDb, "[]");
		await Bun.write(path.join(dir, ".clangd"), "CompilationDatabase: build/i86\n");
		expect(await findCompileCommandsPath(dir)).toBe(variantDb);
	});

	it("falls back to default search when .clangd has no CompilationDatabase", async () => {
		const dir = await fs.mkdtemp(path.join(root, "ws-"));
		const target = path.join(dir, "compile_commands.json");
		await Bun.write(target, "[]");
		await Bun.write(path.join(dir, ".clangd"), "InlayHints:\n  Enabled: no\n");
		expect(await findCompileCommandsPath(dir)).toBe(target);
	});
});

// --- parseClangdCompilationDatabase ----------------------------------------

describe("parseClangdCompilationDatabase", () => {
	it("returns null when .clangd is missing", async () => {
		const dir = await fs.mkdtemp(path.join(root, "no-clangd-"));
		expect(await parseClangdCompilationDatabase(dir)).toBeNull();
	});

	it("resolves a directory-valued directive to <dir>/compile_commands.json", async () => {
		const dir = await fs.mkdtemp(path.join(root, "dirval-"));
		await fs.mkdir(path.join(dir, "build"));
		const target = path.join(dir, "build", "compile_commands.json");
		await Bun.write(target, "[]");
		await Bun.write(path.join(dir, ".clangd"), "CompilationDatabase: build\n");
		expect(await parseClangdCompilationDatabase(dir)).toBe(target);
	});

	it("accepts a file-valued directive", async () => {
		const dir = await fs.mkdtemp(path.join(root, "fileval-"));
		await fs.mkdir(path.join(dir, "build"));
		const target = path.join(dir, "build", "compile_commands.json");
		await Bun.write(target, "[]");
		await Bun.write(path.join(dir, ".clangd"), "CompilationDatabase: build/compile_commands.json\n");
		expect(await parseClangdCompilationDatabase(dir)).toBe(target);
	});

	it("returns null on missing target", async () => {
		const dir = await fs.mkdtemp(path.join(root, "missing-"));
		await Bun.write(path.join(dir, ".clangd"), "CompilationDatabase: build/does/not/exist\n");
		expect(await parseClangdCompilationDatabase(dir)).toBeNull();
	});

	it("returns null on malformed YAML (graceful)", async () => {
		const dir = await fs.mkdtemp(path.join(root, "badyaml-"));
		await Bun.write(path.join(dir, ".clangd"), "CompilationDatabase: [build\n  foo: bar\n");
		expect(await parseClangdCompilationDatabase(dir)).toBeNull();
	});
});

// --- loadCompileCommandsIndex ----------------------------------------------

describe("loadCompileCommandsIndex", () => {
	it("parses absolute paths into a Set", async () => {
		const dir = await fs.mkdtemp(path.join(root, "abs-"));
		const p = path.join(dir, "compile_commands.json");
		await Bun.write(
			p,
			JSON.stringify([
				{ directory: dir, file: "/abs/foo.c" },
				{ directory: dir, file: "/abs/bar.c" },
			]),
		);
		const idx = await loadCompileCommandsIndex(p);
		expect(idx).not.toBeNull();
		expect(idx!.files.size).toBe(2);
		expect(idx!.files.has(path.resolve(dir, "/abs/foo.c"))).toBe(true);
	});

	it("resolves relative paths against the entry `directory`", async () => {
		const dir = await fs.mkdtemp(path.join(root, "rel-"));
		const buildDir = path.join(dir, "build");
		await fs.mkdir(buildDir);
		const p = path.join(buildDir, "compile_commands.json");
		await Bun.write(p, JSON.stringify([{ directory: buildDir, file: "../src/foo.c" }]));
		const idx = await loadCompileCommandsIndex(p);
		expect(idx!.files.has(path.join(dir, "src", "foo.c"))).toBe(true);
	});

	it("returns null on malformed JSON", async () => {
		const dir = await fs.mkdtemp(path.join(root, "malformed-"));
		const p = path.join(dir, "compile_commands.json");
		await Bun.write(p, "{not json[");
		expect(await loadCompileCommandsIndex(p)).toBeNull();
	});

	it("returns null when the file is missing", async () => {
		expect(await loadCompileCommandsIndex(path.join(root, "nope.json"))).toBeNull();
	});

	it("caches by mtime — second call returns the same instance", async () => {
		const dir = await fs.mkdtemp(path.join(root, "cache-"));
		const p = path.join(dir, "compile_commands.json");
		await Bun.write(p, JSON.stringify([{ directory: dir, file: "/abs/foo.c" }]));
		const a = await loadCompileCommandsIndex(p);
		const b = await loadCompileCommandsIndex(p);
		expect(b).toBe(a);
	});

	it("invalidates cache when mtime changes", async () => {
		const dir = await fs.mkdtemp(path.join(root, "invalidate-"));
		const p = path.join(dir, "compile_commands.json");
		await Bun.write(p, JSON.stringify([{ directory: dir, file: "/abs/foo.c" }]));
		const first = await loadCompileCommandsIndex(p);
		const future = new Date(Date.now() + 5000);
		await Bun.write(p, JSON.stringify([{ directory: dir, file: "/abs/bar.c" }]));
		await fs.utimes(p, future, future);
		const second = await loadCompileCommandsIndex(p);
		expect(second).not.toBe(first);
		expect(second!.files.has(path.resolve(dir, "/abs/bar.c"))).toBe(true);
		expect(second!.files.has(path.resolve(dir, "/abs/foo.c"))).toBe(false);
	});
});

// --- findIncludingTUs ------------------------------------------------------

function stubReadFile(files: Record<string, string>) {
	return async (p: string): Promise<string | null> => files[p] ?? null;
}

describe("findIncludingTUs", () => {
	it("matches quoted include by basename", async () => {
		const files = {
			"/repo/src/a.cpp": '#include "foo.h"\n',
			"/repo/src/b.cpp": '#include "other.h"\n',
		};
		const tus = await findIncludingTUs(new Set(Object.keys(files)), "/repo/include/foo.h", {
			readFile: stubReadFile(files),
		});
		expect(tus).toEqual(["/repo/src/a.cpp"]);
	});

	it("matches angle-bracket include", async () => {
		const files = {
			"/repo/src/a.cpp": "#include <foo.h>\n",
			"/repo/src/b.cpp": "#include <other.h>\n",
		};
		const tus = await findIncludingTUs(new Set(Object.keys(files)), "/repo/include/foo.h", {
			readFile: stubReadFile(files),
		});
		expect(tus).toEqual(["/repo/src/a.cpp"]);
	});

	it("honours maxTUs cap", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 10; i++) files[`/repo/src/tu${i}.cpp`] = '#include "foo.h"\n';
		const tus = await findIncludingTUs(new Set(Object.keys(files)), "/repo/include/foo.h", {
			readFile: stubReadFile(files),
			maxTUs: 3,
		});
		expect(tus).toHaveLength(3);
	});

	it("default maxTUs is 32", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 50; i++) files[`/repo/src/tu${i}.cpp`] = '#include "foo.h"\n';
		const tus = await findIncludingTUs(new Set(Object.keys(files)), "/repo/include/foo.h", {
			readFile: stubReadFile(files),
		});
		expect(tus).toHaveLength(32);
	});

	it("returns empty when no TU includes the header", async () => {
		const files = {
			"/repo/src/a.cpp": '#include "other.h"\n',
			"/repo/src/b.cpp": "int x;\n",
		};
		const tus = await findIncludingTUs(new Set(Object.keys(files)), "/repo/include/foo.h", {
			readFile: stubReadFile(files),
		});
		expect(tus).toEqual([]);
	});

	it("skips TUs whose readFile returns null (unreadable)", async () => {
		const tus = await findIncludingTUs(
			new Set(["/repo/src/good.cpp", "/repo/src/missing.cpp"]),
			"/repo/include/foo.h",
			{
				readFile: async p => (p === "/repo/src/missing.cpp" ? null : '#include "foo.h"\n'),
			},
		);
		expect(tus).toEqual(["/repo/src/good.cpp"]);
	});
});
