import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { extractCodeBlocks } from "@oh-my-pi/pi-coding-agent/lsp/markdown/extract-code-blocks";
import { extractFencedBlocks } from "@oh-my-pi/pi-coding-agent/lsp/markdown/parse";

const FIXTURE_DOC = `# Top

\`\`\`bash
echo "hello world"
\`\`\`

Some prose between blocks.

\`\`\`typescript
const x: number = 42;
const y = x + 1;
\`\`\`

A block with no language tag:

\`\`\`
plain content
spanning two lines
\`\`\`

A tilde-fenced block:

~~~yaml
name: tilde-test
type: example
~~~
`;

const NESTED_DOC = `# Nested

\`\`\`\`markdown
This outer block contains an inner ~~~ fence:
~~~ts
const inner = 1;
~~~
End of inner.
\`\`\`\`
`;

let tmpRoot = "";
let fixturePath = "";

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-md-blocks-"));
	fixturePath = path.join(tmpRoot, "fixture.md");
	await Bun.write(fixturePath, FIXTURE_DOC);
});

afterEach(async () => {
	if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("extractFencedBlocks (pure)", () => {
	it("extracts every fenced block when no lang filter is given", () => {
		const blocks = extractFencedBlocks(FIXTURE_DOC);
		expect(blocks).toHaveLength(4);
		const langs = blocks.map(b => b.lang);
		expect(langs).toEqual(["bash", "typescript", "", "yaml"]);
	});

	it("preserves block bodies verbatim, joined by newlines", () => {
		const blocks = extractFencedBlocks(FIXTURE_DOC);
		const bash = blocks.find(b => b.lang === "bash")!;
		expect(bash.body).toBe('echo "hello world"');
		const ts = blocks.find(b => b.lang === "typescript")!;
		expect(ts.body.split("\n")).toEqual(["const x: number = 42;", "const y = x + 1;"]);
	});

	it("supports tilde fences alongside backtick fences", () => {
		const blocks = extractFencedBlocks(FIXTURE_DOC);
		const yaml = blocks.find(b => b.lang === "yaml")!;
		expect(yaml.body).toContain("name: tilde-test");
	});

	it("preserves blocks with no language tag (lang: '')", () => {
		const blocks = extractFencedBlocks(FIXTURE_DOC);
		const untagged = blocks.find(b => b.lang === "");
		expect(untagged).toBeTruthy();
		expect(untagged!.body).toContain("plain content");
		expect(untagged!.body).toContain("spanning two lines");
	});

	it("treats a different fence character inside a block as content (nested)", () => {
		// `````markdown ... ````` should be one outer block whose body contains the inner ~~~ts ... ~~~ verbatim.
		const blocks = extractFencedBlocks(NESTED_DOC);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.lang).toBe("markdown");
		expect(blocks[0]!.body).toContain("~~~ts");
		expect(blocks[0]!.body).toContain("const inner = 1;");
		expect(blocks[0]!.body).toContain("~~~\nEnd of inner.");
	});

	it("returns an empty array for a doc with no fenced blocks", () => {
		expect(extractFencedBlocks("# Just headings\n\nProse only.\n")).toHaveLength(0);
	});
});

describe("extractCodeBlocks (file)", () => {
	it("returns all blocks when no lang filter is supplied", async () => {
		const blocks = await extractCodeBlocks(fixturePath);
		expect(blocks).toHaveLength(4);
	});

	it("filters by language tag (case-insensitive)", async () => {
		const bashBlocks = await extractCodeBlocks(fixturePath, "bash");
		expect(bashBlocks).toHaveLength(1);
		expect(bashBlocks[0]!.body).toContain("echo");

		const yamlBlocksUpper = await extractCodeBlocks(fixturePath, "YAML");
		expect(yamlBlocksUpper).toHaveLength(1);
		expect(yamlBlocksUpper[0]!.lang).toBe("yaml");
	});

	it("returns an empty array when the language filter matches nothing", async () => {
		const blocks = await extractCodeBlocks(fixturePath, "python");
		expect(blocks).toEqual([]);
	});

	it("throws a clear error when the file does not exist", async () => {
		const missing = path.join(tmpRoot, "nope.md");
		await expect(extractCodeBlocks(missing)).rejects.toThrow(/cannot read file/);
	});

	it("populates 0-based startLine and endLine on each block", async () => {
		const blocks = await extractCodeBlocks(fixturePath, "bash");
		const block = blocks[0]!;
		expect(block.startLine).toBeGreaterThanOrEqual(0);
		expect(block.endLine).toBeGreaterThan(block.startLine);
	});
});
