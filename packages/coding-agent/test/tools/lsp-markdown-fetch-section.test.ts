import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fetchSection } from "@oh-my-pi/pi-coding-agent/lsp/markdown/fetch-section";
import {
	AmbiguousHeadingError,
	extractHeadings,
	parseFrontmatter,
	resolveHeadingPath,
} from "@oh-my-pi/pi-coding-agent/lsp/markdown/parse";

const FIXTURE_DOC = `---
name: test-doc
type: reference
description: A fixture document for testing.
---

# Top Level

Intro paragraph for the top-level section.

## Section A

Content of section A goes here. It has multiple words.

### Sub A1

Nested content.

## Section B

Section B content with some words.

\`\`\`bash
echo "hello world"
\`\`\`

More prose after the code block.

\`\`\`typescript
const x: number = 42;
const y = x + 1;
\`\`\`
`;

const AMBIGUOUS_DOC = `# Project A

## Notes

A-notes content.

# Project B

## Notes

B-notes content.
`;

let tmpRoot = "";
let fixturePath = "";

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-md-fetch-"));
	fixturePath = path.join(tmpRoot, "fixture.md");
	await Bun.write(fixturePath, FIXTURE_DOC);
});

afterEach(async () => {
	if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("parseFrontmatter", () => {
	it("parses key/value frontmatter into an object", () => {
		const { frontmatter, body } = parseFrontmatter(FIXTURE_DOC);
		expect(frontmatter.name).toBe("test-doc");
		expect(frontmatter.type).toBe("reference");
		expect(frontmatter.description).toBe("A fixture document for testing.");
		expect(body).toContain("# Top Level");
		expect(body).not.toContain("name: test-doc");
	});

	it("returns empty frontmatter and untouched body when no opening ---", () => {
		const { frontmatter, body } = parseFrontmatter("# Just a heading\n\nContent.\n");
		expect(frontmatter).toEqual({});
		expect(body).toContain("# Just a heading");
	});

	it("returns empty frontmatter when block is unclosed", () => {
		const { frontmatter, body } = parseFrontmatter("---\nkey: value\n# no closing\n");
		expect(frontmatter).toEqual({});
		expect(body).toContain("# no closing");
	});

	it("handles a doc with frontmatter only and no body", () => {
		const { frontmatter, body } = parseFrontmatter("---\na: 1\nb: 2\n---\n");
		expect(frontmatter.a).toBeDefined();
		expect(body.trim()).toBe("");
	});
});

describe("extractHeadings", () => {
	it("extracts ATX headings with levels and texts", () => {
		const headings = extractHeadings(FIXTURE_DOC);
		const texts = headings.map(h => h.text);
		expect(texts).toContain("Top Level");
		expect(texts).toContain("Section A");
		expect(texts).toContain("Sub A1");
		expect(texts).toContain("Section B");
	});

	it("computes heading paths via the ' > ' separator", () => {
		const headings = extractHeadings(FIXTURE_DOC);
		const byText = Object.fromEntries(headings.map(h => [h.text, h]));
		expect(byText["Top Level"]!.headingPath).toBe("Top Level");
		expect(byText["Section A"]!.headingPath).toBe("Top Level > Section A");
		expect(byText["Sub A1"]!.headingPath).toBe("Top Level > Section A > Sub A1");
		expect(byText["Section B"]!.headingPath).toBe("Top Level > Section B");
	});

	it("ignores headings inside fenced code blocks", () => {
		const content = "# Real\n\n```\n# Fake\n```\n\n# Also Real\n";
		const headings = extractHeadings(content);
		expect(headings.map(h => h.text)).toEqual(["Real", "Also Real"]);
	});

	it("computes word counts and first-line previews", () => {
		const headings = extractHeadings(FIXTURE_DOC);
		const sectionA = headings.find(h => h.text === "Section A")!;
		expect(sectionA.wordCount).toBeGreaterThan(0);
		expect(sectionA.firstLine).toContain("Content of section A");
	});

	it("returns an empty array for a doc with no headings", () => {
		expect(extractHeadings("Just prose here.\n")).toHaveLength(0);
	});
});

describe("resolveHeadingPath", () => {
	it("resolves an exact full path", () => {
		const headings = extractHeadings(FIXTURE_DOC);
		const h = resolveHeadingPath(headings, "Top Level > Section A > Sub A1");
		expect(h?.text).toBe("Sub A1");
	});

	it("matches case-insensitively and tolerates whitespace around '>'", () => {
		const headings = extractHeadings(FIXTURE_DOC);
		const h = resolveHeadingPath(headings, "  TOP LEVEL  >   section a  ");
		expect(h?.text).toBe("Section A");
	});

	it("resolves an unambiguous bare last segment", () => {
		const headings = extractHeadings(FIXTURE_DOC);
		const h = resolveHeadingPath(headings, "Sub A1");
		expect(h?.text).toBe("Sub A1");
	});

	it("returns null for a heading that does not exist", () => {
		const headings = extractHeadings(FIXTURE_DOC);
		expect(resolveHeadingPath(headings, "Nonexistent Heading")).toBeNull();
	});

	it("throws AmbiguousHeadingError when multiple headings match a bare segment", () => {
		const headings = extractHeadings(AMBIGUOUS_DOC);
		let err: unknown;
		try {
			resolveHeadingPath(headings, "Notes");
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(AmbiguousHeadingError);
		const ambig = err as AmbiguousHeadingError;
		expect(ambig.candidates).toHaveLength(2);
		// Error message must include line numbers so the caller can disambiguate.
		expect(ambig.message).toMatch(/line \d+/);
		expect(ambig.message).toContain("Project A > Notes");
		expect(ambig.message).toContain("Project B > Notes");
	});

	it("disambiguates when a parent segment is supplied", () => {
		const headings = extractHeadings(AMBIGUOUS_DOC);
		const h = resolveHeadingPath(headings, "Project A > Notes");
		expect(h?.headingPath).toBe("Project A > Notes");
	});
});

describe("fetchSection", () => {
	it("returns the body of a top-level section", async () => {
		const r = await fetchSection(fixturePath, "Section B");
		expect(r.body).toContain("Section B content");
		expect(r.headingPath).toBe("Top Level > Section B");
	});

	it("returns the body of a nested section via the full path", async () => {
		const r = await fetchSection(fixturePath, "Top Level > Section A > Sub A1");
		expect(r.body).toContain("Nested content");
		expect(r.headingPath).toBe("Top Level > Section A > Sub A1");
	});

	it("matches case-insensitively across the path", async () => {
		const r = await fetchSection(fixturePath, "top level > section a");
		expect(r.body).toContain("Content of section A");
	});

	it("populates the heading line and end-line as 1-based indices", async () => {
		const r = await fetchSection(fixturePath, "Section A");
		expect(r.headingLine).toBeGreaterThan(0);
		expect(r.endLine).toBeGreaterThanOrEqual(r.headingLine);
	});

	it("includes the heading text (with leading #) on the result", async () => {
		const r = await fetchSection(fixturePath, "Section A");
		expect(r.heading.startsWith("#")).toBe(true);
		expect(r.heading).toContain("Section A");
	});

	it("returns an empty body for a heading with no content beneath it", async () => {
		const empty = path.join(tmpRoot, "empty.md");
		await Bun.write(empty, "# Empty\n");
		const r = await fetchSection(empty, "Empty");
		expect(r.body).toBe("");
	});

	it("throws when the heading is missing and lists available paths", async () => {
		await expect(fetchSection(fixturePath, "Nowhere")).rejects.toThrow(/heading not found/);
		await expect(fetchSection(fixturePath, "Nowhere")).rejects.toThrow(/Available heading paths/);
	});

	it("throws AmbiguousHeadingError when the path is ambiguous", async () => {
		const ambig = path.join(tmpRoot, "ambig.md");
		await Bun.write(ambig, AMBIGUOUS_DOC);
		await expect(fetchSection(ambig, "Notes")).rejects.toBeInstanceOf(AmbiguousHeadingError);
	});

	it("throws a clear error when the file does not exist", async () => {
		const missing = path.join(tmpRoot, "nope.md");
		await expect(fetchSection(missing, "Anything")).rejects.toThrow(/cannot read file/);
	});

	it("supports trimming whitespace around segments", async () => {
		const r = await fetchSection(fixturePath, "  Top Level  >  Section A  ");
		expect(r.body).toContain("Content of section A");
	});

	it("body ends at the next heading line of any level (not just the next sibling)", async () => {
		const r = await fetchSection(fixturePath, "Top Level > Section A");
		// Body runs from after the Section A heading up to (but excluding) the Sub A1 heading.
		expect(r.body).toContain("Content of section A");
		expect(r.body).not.toContain("### Sub A1");
		expect(r.body).not.toContain("Section B content");
	});
});
