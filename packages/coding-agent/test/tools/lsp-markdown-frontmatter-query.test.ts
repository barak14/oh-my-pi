import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	DEFAULT_FRONTMATTER_QUERY_CAP,
	frontmatterQuery,
} from "@oh-my-pi/pi-coding-agent/lsp/markdown/frontmatter-query";
import { TempDir } from "@oh-my-pi/pi-utils";

let tmp: TempDir;
let root: string;

beforeEach(async () => {
	tmp = await TempDir.create("@frontmatter-query-test-");
	root = tmp.absolute();
});

afterEach(async () => {
	await tmp.remove();
});

async function writeFixture(rel: string, content: string): Promise<string> {
	const abs = path.join(root, rel);
	await Bun.write(abs, content);
	return abs;
}

describe("frontmatterQuery", () => {
	it("returns all frontmatter files when no filters are given", async () => {
		const a = await writeFixture("a.md", "---\nname: alpha\ndescription: A doc\ntype: reference\n---\nbody\n");
		const b = await writeFixture("b.md", "---\nname: beta\ndescription: B doc\ntype: postmortem\n---\nbody\n");
		const c = await writeFixture("c.md", "---\nname: gamma\ntype: feedback\n---\nbody\n");

		const result = await frontmatterQuery(root, {});
		expect(result.truncated).toBe(false);
		expect(result.scanned).toBe(3);
		const byFile = new Map(result.matches.map(m => [m.file, m]));
		expect(byFile.get(a)?.name).toBe("alpha");
		expect(byFile.get(a)?.description).toBe("A doc");
		expect(byFile.get(a)?.type).toBe("reference");
		expect(byFile.get(b)?.type).toBe("postmortem");
		expect(byFile.get(c)?.description).toBeNull();
	});

	it("filters by exact `type` field", async () => {
		await writeFixture("a.md", "---\nname: alpha\ntype: reference\n---\n");
		const target = await writeFixture("b.md", "---\nname: beta\ntype: postmortem\n---\n");
		await writeFixture("c.md", "---\nname: gamma\ntype: feedback\n---\n");

		const result = await frontmatterQuery(root, { type: "postmortem" });
		expect(result.matches.map(m => m.file)).toEqual([target]);
	});

	it("filters by `name` substring case-insensitively", async () => {
		const hit = await writeFixture("a.md", "---\nname: AlphaBetaGamma\n---\n");
		await writeFixture("b.md", "---\nname: zeta\n---\n");

		const result = await frontmatterQuery(root, { name: "betag" });
		expect(result.matches.map(m => m.file)).toEqual([hit]);
	});

	it("filters by `field` presence regardless of value", async () => {
		const withAuthor = await writeFixture("a.md", "---\nname: alpha\nauthor: andrew\n---\n");
		await writeFixture("b.md", "---\nname: beta\n---\n");
		const emptyAuthor = await writeFixture("c.md", "---\nname: gamma\nauthor: ''\n---\n");

		const result = await frontmatterQuery(root, { field: "author" });
		const files = new Set(result.matches.map(m => m.file));
		expect(files.has(withAuthor)).toBe(true);
		expect(files.has(emptyAuthor)).toBe(true);
		expect(files.size).toBe(2);
	});

	it("ANDs multiple filters together", async () => {
		await writeFixture("a.md", "---\nname: alpha-doc\ntype: reference\n---\n");
		const target = await writeFixture("b.md", "---\nname: alpha-spec\ntype: postmortem\n---\n");
		await writeFixture("c.md", "---\nname: beta\ntype: postmortem\n---\n");

		const result = await frontmatterQuery(root, { type: "postmortem", name: "alpha" });
		expect(result.matches.map(m => m.file)).toEqual([target]);
	});

	it("excludes files without any frontmatter", async () => {
		await writeFixture("a.md", "# just a heading\n\nno frontmatter here\n");
		const withFm = await writeFixture("b.md", "---\nname: beta\n---\nbody\n");

		const result = await frontmatterQuery(root, {});
		expect(result.matches.map(m => m.file)).toEqual([withFm]);
	});

	it("falls back to basename when frontmatter has no `name` field", async () => {
		const file = await writeFixture("orphan-doc.md", "---\ntype: reference\n---\nbody\n");
		const result = await frontmatterQuery(root, {});
		const match = result.matches.find(m => m.file === file);
		expect(match?.name).toBe("orphan-doc");
	});

	it("walks subdirectories recursively", async () => {
		const nested = await writeFixture(path.join("nested", "deep", "doc.md"), "---\nname: deep-one\n---\n");
		const result = await frontmatterQuery(root, {});
		expect(result.matches.map(m => m.file)).toContain(nested);
	});

	it("skips node_modules / .git / dist / build", async () => {
		const wanted = await writeFixture("keeper.md", "---\nname: keeper\n---\n");
		await writeFixture(path.join("node_modules", "pkg", "doc.md"), "---\nname: nm\n---\n");
		await writeFixture(path.join(".git", "notes", "doc.md"), "---\nname: git\n---\n");
		await writeFixture(path.join("dist", "out.md"), "---\nname: dist\n---\n");
		await writeFixture(path.join("build", "out.md"), "---\nname: build\n---\n");

		const result = await frontmatterQuery(root, {});
		const files = result.matches.map(m => m.file);
		expect(files).toEqual([wanted]);
	});

	it("scans a single .md file when path points at a file", async () => {
		const file = await writeFixture("only.md", "---\nname: only-one\ntype: reference\n---\n");
		await writeFixture("other.md", "---\nname: other\n---\n");

		const result = await frontmatterQuery(root, { path: file });
		expect(result.scanned).toBe(1);
		expect(result.matches.map(m => m.file)).toEqual([file]);
	});

	it("returns empty for a non-existent path without throwing", async () => {
		const missing = path.join(root, "does-not-exist");
		const result = await frontmatterQuery(root, { path: missing });
		expect(result).toEqual({ matches: [], scanned: 0, truncated: false });
	});

	it("honors the soft cap and reports truncated", async () => {
		await writeFixture("a.md", "---\nname: a\n---\n");
		await writeFixture("b.md", "---\nname: b\n---\n");
		await writeFixture("c.md", "---\nname: c\n---\n");
		await writeFixture("d.md", "---\nname: d\n---\n");

		const result = await frontmatterQuery(root, { cap: 2 });
		expect(result.truncated).toBe(true);
		expect(result.scanned).toBe(2);
		expect(result.matches.length).toBe(2);
	});

	it("exposes a sane default cap", () => {
		expect(DEFAULT_FRONTMATTER_QUERY_CAP).toBeGreaterThanOrEqual(5000);
	});

	it("treats a non-markdown file path as empty", async () => {
		const file = await writeFixture("notes.txt", "---\nname: ignored\n---\n");
		const result = await frontmatterQuery(root, { path: file });
		expect(result.matches).toEqual([]);
		expect(result.scanned).toBe(0);
	});
});
