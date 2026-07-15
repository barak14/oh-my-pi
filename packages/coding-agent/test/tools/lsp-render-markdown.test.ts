import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { renderResult } from "@oh-my-pi/pi-coding-agent/lsp/render";
import * as themeModule from "@oh-my-pi/pi-coding-agent/modes/theme/theme";

let cwd: string;
let prevCwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lsp-render-md-"));
	prevCwd = process.cwd();
	process.chdir(cwd);
});

afterEach(async () => {
	process.chdir(prevCwd);
	await fs.rm(cwd, { recursive: true, force: true });
});

async function getTheme() {
	await themeModule.initTheme(false, undefined, undefined, "dark", "light");
	const theme = await themeModule.getThemeByName("dark");
	expect(theme).toBeDefined();
	return theme!;
}

function strip(lines: readonly string[]): string {
	return Bun.stripANSI(lines.join("\n"));
}

describe("lsp render — markdown symbols", () => {
	it("appends per-section word counts when file is markdown", async () => {
		const md = [
			"# Top heading",
			"alpha beta gamma",
			"more words here",
			"",
			"## Subsection",
			"single body line only",
			"",
			"# Second top",
			"one two three four five",
		].join("\n");
		await fs.writeFile(path.join(cwd, "doc.md"), md, "utf8");

		const symbolsText = [
			"Symbols in doc.md:",
			"📄 Top heading @ line 1",
			"  📄 Subsection @ line 5",
			"📄 Second top @ line 8",
		].join("\n");

		const theme = await getTheme();
		const component = renderResult(
			{ content: [{ type: "text", text: symbolsText }] },
			{ expanded: true, isPartial: false },
			theme,
			{ action: "symbols", file: "doc.md" },
		);

		const rendered = strip(component.render(160));
		// "Top heading" body is "alpha beta gamma\nmore words here\n" between line 1 and line 5
		// Line 5 itself ("## Subsection") is excluded from the body.
		expect(rendered).toContain("Top heading");
		expect(rendered).toMatch(/line 1.*6 words/s);
		expect(rendered).toMatch(/line 5.*4 words/s);
		expect(rendered).toMatch(/line 8.*5 words/s);
	});

	it("does not add word counts for non-markdown symbols", async () => {
		const symbolsText = ["Symbols in src/foo.ts:", "⚙ helper @ line 3", "⚙ main @ line 12"].join("\n");

		const theme = await getTheme();
		const component = renderResult(
			{ content: [{ type: "text", text: symbolsText }] },
			{ expanded: true, isPartial: false },
			theme,
			{ action: "symbols", file: "src/foo.ts" },
		);

		const rendered = strip(component.render(160));
		expect(rendered).toContain("helper");
		expect(rendered).not.toMatch(/\d+\s*words?/);
	});
});

describe("lsp render — markdown diagnostics", () => {
	it("groups markdown diagnostics by source doc and class in expanded view", async () => {
		const text = [
			"2 error(s), 2 warning(s)",
			"docs/a.md:5:1 [error] [marksman] Link to './missing.md' not found (broken-link)",
			'docs/a.md:12:1 [warning] [marksman] Duplicate heading "Intro" (duplicate-heading)',
			"docs/b.md:3:1 [error] [marksman] Broken link to './gone.md' (broken-link)",
			"docs/b.md:8:1 [warning] [marksman] Some other note (other-issue)",
		].join("\n");

		const theme = await getTheme();
		const component = renderResult(
			{ content: [{ type: "text", text }] },
			{ expanded: true, isPartial: false },
			theme,
			{ action: "diagnostics", file: "docs/a.md" },
		);

		const rendered = strip(component.render(200));
		// Both files surface as group headers
		expect(rendered).toContain("docs/a.md");
		expect(rendered).toContain("docs/b.md");
		// Class labels appear
		expect(rendered).toContain("broken-link");
		expect(rendered).toContain("duplicate-heading");
		expect(rendered).toContain("other");
		// The "(2)" total per a.md and "(2)" per b.md
		expect(rendered).toContain("(2)");
		// Each diagnostic message is preserved in some form
		expect(rendered).toContain("not found");
		expect(rendered).toContain("Duplicate heading");
	});

	it("leaves non-markdown diagnostics unchanged (no class labels)", async () => {
		const text = [
			"1 error(s)",
			"src/foo.ts:10:5 [error] [tsc] Type 'string' is not assignable to type 'number' (TS2322)",
		].join("\n");

		const theme = await getTheme();
		const component = renderResult(
			{ content: [{ type: "text", text }] },
			{ expanded: true, isPartial: false },
			theme,
			{ action: "diagnostics", file: "src/foo.ts" },
		);

		const rendered = strip(component.render(200));
		expect(rendered).toContain("src/foo.ts");
		expect(rendered).toContain("Type 'string' is not assignable");
		// No class header should be injected for non-markdown
		expect(rendered).not.toContain("broken-link");
		expect(rendered).not.toContain("duplicate-heading");
	});

	it("for mixed file: '*' results, groups markdown and leaves non-markdown flat", async () => {
		const text = [
			"2 error(s), 1 warning(s)",
			"docs/a.md:5:1 [error] [marksman] Link to './missing.md' not found (broken-link)",
			'docs/a.md:12:1 [warning] [marksman] Duplicate heading "Intro" (duplicate-heading)',
			"src/foo.ts:7:3 [error] [tsc] Cannot find name 'foo' (TS2304)",
		].join("\n");

		const theme = await getTheme();
		const component = renderResult(
			{ content: [{ type: "text", text }] },
			{ expanded: true, isPartial: false },
			theme,
			{ action: "diagnostics", file: "*" },
		);

		const rendered = strip(component.render(200));
		// Markdown grouping is present
		expect(rendered).toContain("docs/a.md");
		expect(rendered).toContain("broken-link");
		expect(rendered).toContain("duplicate-heading");
		// Non-markdown still rendered (flat) below
		expect(rendered).toContain("src/foo.ts");
		expect(rendered).toContain("Cannot find name");
	});
});
