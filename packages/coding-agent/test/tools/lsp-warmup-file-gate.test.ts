import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { lspFileTypeGlob, workspaceHasMatchingFileType } from "@oh-my-pi/pi-coding-agent/lsp";

describe("lspFileTypeGlob", () => {
	test("maps a single extension to a basename glob", () => {
		expect(lspFileTypeGlob([".rs"])).toBe("*.rs");
	});

	test("joins multiple extensions into a brace alternation", () => {
		expect(lspFileTypeGlob([".cs", ".csx", ".cshtml", ".razor"])).toBe("{*.cs,*.csx,*.cshtml,*.razor}");
	});

	test("dedupes and passes bare filenames through", () => {
		expect(lspFileTypeGlob([".go", ".go", "Makefile"])).toBe("{*.go,Makefile}");
	});
});

describe("workspaceHasMatchingFileType", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
	});

	const mkproject = async (files: Record<string, string>): Promise<string> => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lsp-gate-"));
		tempDirs.push(dir);
		for (const [rel, content] of Object.entries(files)) {
			const abs = path.join(dir, rel);
			await fs.mkdir(path.dirname(abs), { recursive: true });
			await Bun.write(abs, content);
		}
		return dir;
	};

	test("false when the workspace has no file of the given types", async () => {
		// The exact csharp-ls scenario: a git repo with TypeScript but zero C#.
		const dir = await mkproject({ ".git/HEAD": "ref: refs/heads/main\n", "src/index.ts": "export const x = 1;\n" });
		expect(await workspaceHasMatchingFileType(dir, [".cs", ".csx", ".cshtml", ".razor"])).toBe(false);
	});

	test("true when at least one matching file exists anywhere in the tree", async () => {
		const dir = await mkproject({ "src/app/Program.cs": "class P { static void Main() {} }\n" });
		expect(await workspaceHasMatchingFileType(dir, [".cs", ".csx"])).toBe(true);
	});

	test("matches via any extension in a multi-type set", async () => {
		const dir = await mkproject({ "ui/Component.razor": "<h1>hi</h1>\n" });
		expect(await workspaceHasMatchingFileType(dir, [".cs", ".csx", ".cshtml", ".razor"])).toBe(true);
	});

	test("empty file-type list is never a match", async () => {
		const dir = await mkproject({ "src/index.ts": "export {};\n" });
		expect(await workspaceHasMatchingFileType(dir, [])).toBe(false);
	});

	test("ignores gitignored matches so vendored files don't trigger warmup", async () => {
		const dir = await mkproject({
			".git/HEAD": "ref: refs/heads/main\n",
			".gitignore": "vendor/\n",
			"vendor/Lib.cs": "class Lib {}\n",
			"src/index.ts": "export {};\n",
		});
		expect(await workspaceHasMatchingFileType(dir, [".cs"])).toBe(false);
	});
});
