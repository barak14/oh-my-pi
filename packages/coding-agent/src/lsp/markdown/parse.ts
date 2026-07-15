/**
 * Markdown parser primitives — pure functions over file content.
 *
 * Scope:
 *   - ATX heading extraction with line ranges, word counts, first-line previews
 *   - Heading-path resolution ("H1 > H2 > H3", case-insensitive)
 *   - YAML frontmatter parsing (delegates to OMP's pi-utils helper)
 *   - Fenced code-block extraction (` ``` ` and `~~~`, optional lang filter)
 *
 * No I/O — callers read the file and pass content. The file-aware wrappers live
 * in `fetch-section.ts` and `extract-code-blocks.ts`.
 *
 * Frontmatter parsing uses `@oh-my-pi/pi-utils.parseFrontmatter`, which uses
 * `Bun.YAML.parse` under the hood. The result shape is
 * `{ frontmatter, body }` per the OMP convention.
 * `resolveHeadingPath` throws on ambiguity rather than silently returning the
 * first match, and includes candidate line numbers in the error so callers can
 * disambiguate.
 */

import { parseFrontmatter as parseFrontmatterRaw } from "@oh-my-pi/pi-utils";

// ---------------------------------------------------------------------------
// Heading types
// ---------------------------------------------------------------------------

export interface MarkdownHeading {
	/** Heading text (without the leading `#` characters). */
	text: string;
	/** ATX level 1–6. */
	level: number;
	/** 0-based line index of the heading line in the file. */
	line: number;
	/** 0-based line index of the last line in the section body (inclusive). */
	endLine: number;
	/** Word count of the section body (lines between this heading and the next). */
	wordCount: number;
	/** First non-blank body line, trimmed. Empty string if section is empty. */
	firstLine: string;
	/** Heading path — e.g. `"Install > Linux > Requirements"`. */
	headingPath: string;
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

export interface FrontmatterResult {
	/** Parsed frontmatter fields. Empty object when no frontmatter present. */
	frontmatter: Record<string, unknown>;
	/** File body with the frontmatter block stripped. */
	body: string;
}

/**
 * Parse YAML frontmatter from the start of a markdown document.
 *
 * Returns `{ frontmatter: {}, body: <input> }` when no frontmatter is present
 * or the block is unclosed. Otherwise returns the parsed fields and the body
 * with the `--- … ---` block removed.
 */
export function parseFrontmatter(content: string): FrontmatterResult {
	const { frontmatter, body } = parseFrontmatterRaw(content, { level: "off" });
	return { frontmatter, body };
}

// ---------------------------------------------------------------------------
// Heading extraction
// ---------------------------------------------------------------------------

const ATX_RE = /^(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/;

/**
 * Extract all ATX headings from markdown content with line ranges, word
 * counts, and first-line previews. Headings inside fenced code blocks
 * (` ``` ` or `~~~`) are skipped.
 */
export function extractHeadings(content: string): MarkdownHeading[] {
	const lines = content.split("\n");
	const headings: MarkdownHeading[] = [];

	let inFence = false;
	let fenceChar = "";

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";

		const fenceMatch = line.match(/^(`{3,}|~{3,})/);
		if (fenceMatch) {
			const char = fenceMatch[1]![0]!;
			if (!inFence) {
				inFence = true;
				fenceChar = char;
			} else if (char === fenceChar) {
				inFence = false;
				fenceChar = "";
			}
		}

		if (inFence) continue;

		const m = line.match(ATX_RE);
		if (!m) continue;

		headings.push({
			text: m[2]!.trim(),
			level: m[1]!.length,
			line: i,
			endLine: i,
			wordCount: 0,
			firstLine: "",
			headingPath: "",
		});
	}

	for (let i = 0; i < headings.length; i++) {
		const h = headings[i]!;
		const nextLine = i + 1 < headings.length ? headings[i + 1]!.line : lines.length;
		h.endLine = nextLine - 1;

		const bodyLines = lines.slice(h.line + 1, nextLine);
		const nonBlank = bodyLines.filter(l => l.trim() !== "");
		h.wordCount = bodyLines.join(" ").trim().split(/\s+/).filter(Boolean).length;
		h.firstLine = nonBlank[0]?.trim() ?? "";
	}

	const ancestorStack: string[] = [];
	for (const h of headings) {
		ancestorStack.length = h.level - 1;
		ancestorStack[h.level - 1] = h.text;
		h.headingPath = ancestorStack.filter(Boolean).join(" > ");
	}

	return headings;
}

// ---------------------------------------------------------------------------
// Heading-path resolution
// ---------------------------------------------------------------------------

/** Thrown when a heading path matches more than one heading. */
export class AmbiguousHeadingError extends Error {
	constructor(
		readonly headingPath: string,
		readonly candidates: readonly MarkdownHeading[],
	) {
		const list = candidates.map(c => `  "${c.headingPath}" (line ${c.line + 1})`).join("\n");
		super(
			`heading path "${headingPath}" is ambiguous; ${candidates.length} candidates:\n${list}\n` +
				`Disambiguate by including more ancestor segments (e.g. "Parent > ${candidates[0]?.text ?? headingPath}").`,
		);
		this.name = "AmbiguousHeadingError";
	}
}

/**
 * Resolve a heading path against a heading tree.
 *
 * Path syntax: `"H1 > H2 > H3"` — segments separated by ` > ` (single space,
 * arrow, single space). Whitespace around segments is normalized; matching is
 * case-insensitive.
 *
 * Resolution order:
 *   1. Exact full headingPath match.
 *   2. Last-segment match. Ancestor segments must each appear (in order) in
 *      the candidate's headingPath when the path is multi-segment.
 *
 * @returns the matched heading, or `null` when none match.
 * @throws {AmbiguousHeadingError} when more than one heading matches.
 */
export function resolveHeadingPath(headings: readonly MarkdownHeading[], headingPath: string): MarkdownHeading | null {
	const normalized = headingPath.trim().toLowerCase();
	const segments = normalized
		.split(">")
		.map(s => s.trim())
		.filter(Boolean);
	if (segments.length === 0) return null;

	const exactFull = headings.filter(h => h.headingPath.toLowerCase() === normalized);
	if (exactFull.length === 1) return exactFull[0]!;
	if (exactFull.length > 1) {
		throw new AmbiguousHeadingError(headingPath, exactFull);
	}

	const lastSegment = segments[segments.length - 1]!;
	const tailMatches = headings.filter(h => h.text.toLowerCase() === lastSegment);

	if (tailMatches.length === 0) return null;
	if (tailMatches.length === 1 && segments.length === 1) return tailMatches[0]!;

	if (segments.length > 1) {
		const narrowed = tailMatches.filter(c => {
			const pathLower = c.headingPath.toLowerCase();
			return segments.every(seg => pathLower.includes(seg));
		});
		if (narrowed.length === 1) return narrowed[0]!;
		if (narrowed.length > 1) throw new AmbiguousHeadingError(headingPath, narrowed);
		return null;
	}

	// Bare last-segment with multiple matches → ambiguous.
	throw new AmbiguousHeadingError(headingPath, tailMatches);
}

// ---------------------------------------------------------------------------
// Fenced code blocks
// ---------------------------------------------------------------------------

export interface CodeBlock {
	/** Language identifier from the fence (e.g. `"bash"`). Empty when omitted. */
	lang: string;
	/** Block body without the fence lines. */
	body: string;
	/** 0-based line index of the opening fence. */
	startLine: number;
	/** 0-based line index of the closing fence. */
	endLine: number;
}

/**
 * Extract fenced code blocks from markdown content.
 *
 * Supports both backtick (` ``` `) and tilde (`~~~`) fences. The closing
 * fence must use the same character as the opener and be at least as long;
 * different-character fences nested inside a block are treated as content.
 *
 * @param langFilter optional language tag (case-insensitive, exact match).
 */
export function extractFencedBlocks(content: string, langFilter?: string): CodeBlock[] {
	const lines = content.split("\n");
	const blocks: CodeBlock[] = [];

	let inBlock = false;
	let openChar = "";
	let openLen = 0;
	let lang = "";
	let startLine = 0;
	const bodyLines: string[] = [];

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";

		if (!inBlock) {
			const m = line.match(/^(`{3,}|~{3,})(.*)/);
			if (m) {
				inBlock = true;
				openChar = m[1]![0]!;
				openLen = m[1]!.length;
				lang = m[2]?.trim() ?? "";
				startLine = i;
				bodyLines.length = 0;
			}
			continue;
		}

		const closeM = line.match(/^(`{3,}|~{3,})\s*$/);
		if (closeM && closeM[1]![0] === openChar && closeM[1]!.length >= openLen) {
			const block: CodeBlock = {
				lang,
				body: bodyLines.join("\n"),
				startLine,
				endLine: i,
			};
			if (!langFilter || lang.toLowerCase() === langFilter.toLowerCase()) {
				blocks.push(block);
			}
			inBlock = false;
			openChar = "";
			openLen = 0;
			lang = "";
		} else {
			bodyLines.push(line);
		}
	}

	return blocks;
}
