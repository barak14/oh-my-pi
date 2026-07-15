/**
 * fetch_section — return the body of a markdown section by heading path.
 *
 * Heading paths use the ` > ` separator (single space, arrow, single space)
 * and are case-insensitive. Paths are durable: they survive line-number shifts
 * under edits, unlike raw line ranges.
 *
 * Pure file I/O — no LSP, no process.
 */

import { isEnoent } from "@oh-my-pi/pi-utils";
import { extractHeadings, resolveHeadingPath } from "./parse";

export interface FetchSectionResult {
	/** Body of the section (lines between the heading and the next heading). */
	body: string;
	/** Heading text as it appears in the source (without leading `#`). */
	heading: string;
	/** Resolved canonical heading path (e.g. `"Install > Linux"`). */
	headingPath: string;
	/** 1-based line of the heading line itself. */
	headingLine: number;
	/** 1-based inclusive end-line of the section body. */
	endLine: number;
	/** Word count of the body. */
	wordCount: number;
}

/**
 * Read `file` and return the body of the section addressed by `headingPath`.
 *
 * @param file        absolute path to a markdown file
 * @param headingPath heading path like `"H1 > H2 > H3"` (case-insensitive,
 *                    whitespace around `>` normalized)
 * @throws when the file cannot be read, the heading is not found, or the path
 *         is ambiguous (see `AmbiguousHeadingError` from `./parse`).
 */
export async function fetchSection(file: string, headingPath: string): Promise<FetchSectionResult> {
	let content: string;
	try {
		content = await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) {
			throw new Error(`fetch_section: cannot read file: ${file}`);
		}
		throw err;
	}

	const headings = extractHeadings(content);
	const resolved = resolveHeadingPath(headings, headingPath);

	if (!resolved) {
		const available = headings.map(h => `  "${h.headingPath}"`).join("\n");
		throw new Error(
			`fetch_section: heading not found: "${headingPath}" in ${file}.\n` +
				`Available heading paths:\n${available || "  (none)"}`,
		);
	}

	const lines = content.split("\n");
	const bodyLines = lines.slice(resolved.line + 1, resolved.endLine + 1);

	return {
		body: bodyLines.join("\n"),
		heading: lines[resolved.line] ?? "",
		headingPath: resolved.headingPath,
		headingLine: resolved.line + 1,
		endLine: resolved.endLine + 1,
		wordCount: resolved.wordCount,
	};
}
