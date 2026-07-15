/**
 * Word counts per heading section.
 *
 * Pure helper used by the markdown render adjustment for `lsp symbols`.
 * Reuses {@link extractHeadings} from `./parse`, which already computes
 * `wordCount` per section (lines between consecutive headings).
 */

import { extractHeadings } from "./parse";

/**
 * Map heading path (e.g. `"Phase A8 > Deliverables"`) to the word count of
 * that section's body. Headings without a path (extremely rare malformed
 * input) are skipped.
 */
export function wordCountByHeading(content: string): Map<string, number> {
	const headings = extractHeadings(content);
	const result = new Map<string, number>();
	for (const h of headings) {
		if (!h.headingPath) continue;
		result.set(h.headingPath, h.wordCount);
	}
	return result;
}

/**
 * Map 1-based line number of each heading line to the section's word count.
 *
 * Symbols returned by the LSP layer carry 1-based line numbers (see
 * `formatDocumentSymbol` in `../utils.ts`), so this keying is what the
 * symbols renderer needs to attach counts without re-resolving heading paths.
 */
export function wordCountByHeadingLine(content: string): Map<number, number> {
	const headings = extractHeadings(content);
	const result = new Map<number, number>();
	for (const h of headings) {
		result.set(h.line + 1, h.wordCount);
	}
	return result;
}
