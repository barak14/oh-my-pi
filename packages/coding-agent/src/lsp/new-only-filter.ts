/**
 * NEW-only diagnostic filter.
 *
 * Captures a pre-edit baseline of diagnostics, then subtracts it from the
 * post-edit set so only diagnostics introduced by the edit surface to the
 * model. Without this, every edit returns the full per-file diagnostic list,
 * which is noise when the file already has pre-existing issues.
 *
 * Algorithm (port from iolaus's `tools/check-after-edit.ts subtractPreEditForFile`):
 *   - Key diagnostics by `(code, normalizedMessage)`. Range column is dropped
 *     because columns shift after edits; range start.line is fuzzed by
 *     `DIFF_LINE_FUZZ` so an unchanged diagnostic that gets pushed up/down a
 *     few lines by the edit still matches.
 *   - Pre-edit index maps key → [startLines] preserving multiplicity (a file
 *     with two pre-existing TS2304 needs to absorb two post-edit TS2304, not
 *     one).
 *   - Per post-edit diagnostic: lookup key, find a pre-edit slot whose line
 *     is within ±DIFF_LINE_FUZZ, pop it. If no slot matches, the diagnostic
 *     is NEW and kept.
 *
 * Pure module: no I/O, no LSP, no globals. Caller wires it into the
 * writethrough flow (capture before sync, filter after diagnostics return).
 */

import type { Diagnostic } from "./types";

/**
 * Tolerance in lines for matching a post-edit diagnostic to a pre-edit one.
 * Three lines covers the common case of a diagnostic shifted by the edit
 * inserting/removing a small block above it without false-matching distant
 * unrelated diagnostics.
 */
export const DIFF_LINE_FUZZ = 3;

/**
 * Normalize a diagnostic message for diff matching:
 *   - Strip embedded `(line N, col M)` and `(N:M)` references. TS cascade
 *     messages embed positions; a column shift after an edit would otherwise
 *     prevent the diff from matching what is the same underlying error.
 *   - Collapse whitespace, trim, lowercase.
 */
export function normalizeForDiff(message: string): string {
	return message
		.replace(/\(line\s+\d+(?:,\s*col(?:umn)?\s+\d+)?\)/gi, "")
		.replace(/\(\d+:\d+\)/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

/** Per-file pre-edit index: `(code::normalizedMessage)` → list of starting line numbers. */
export type PreEditFileIndex = Map<string, number[]>;

/** Per-server pre-edit baseline for one file: server name → its file index. */
export type PreEditBaseline = Map<string, PreEditFileIndex>;

/**
 * Build a `(code, normalizedMessage)` → [startLines] index from a list of
 * diagnostics. Used to capture pre-edit state before writethrough.
 *
 * Multiplicity is preserved (every line stored, no dedup) so the
 * post-edit subtractor can absorb the right number of repeats.
 */
export function buildPerServerPreEditIndex(diagnostics: readonly Diagnostic[]): PreEditFileIndex {
	const index: PreEditFileIndex = new Map();
	for (const d of diagnostics) {
		const key = `${d.code ?? ""}::${normalizeForDiff(d.message)}`;
		const lines = index.get(key);
		if (lines) {
			lines.push(d.range.start.line);
		} else {
			index.set(key, [d.range.start.line]);
		}
	}
	return index;
}

/**
 * Subtract pre-edit diagnostics from post-edit diagnostics for one server.
 *
 * A post-edit diagnostic with the same `(code, normalizedMessage)` and a
 * starting line within ±DIFF_LINE_FUZZ of a pre-edit one consumes that
 * pre-edit slot. Returns the survivor list (NEW diagnostics) and the count
 * of suppressed pre-existing entries.
 */
export function subtractPreEditForServer(
	postDiagnostics: readonly Diagnostic[],
	preIndex: PreEditFileIndex | undefined,
): { kept: Diagnostic[]; suppressed: number } {
	if (!preIndex || preIndex.size === 0) {
		return { kept: [...postDiagnostics], suppressed: 0 };
	}
	// Clone so we can pop matched slots without mutating caller state — the
	// same baseline can be passed to multiple filter calls.
	const remaining = new Map<string, number[]>();
	for (const [k, lines] of preIndex) remaining.set(k, [...lines]);

	const kept: Diagnostic[] = [];
	let suppressed = 0;
	for (const d of postDiagnostics) {
		const key = `${d.code ?? ""}::${normalizeForDiff(d.message)}`;
		const slots = remaining.get(key);
		if (!slots || slots.length === 0) {
			kept.push(d);
			continue;
		}
		const targetLine = d.range.start.line;
		let bestIdx = -1;
		let bestDist = Number.POSITIVE_INFINITY;
		for (let i = 0; i < slots.length; i++) {
			const dist = Math.abs(slots[i]! - targetLine);
			if (dist <= DIFF_LINE_FUZZ && dist < bestDist) {
				bestDist = dist;
				bestIdx = i;
			}
		}
		if (bestIdx === -1) {
			kept.push(d);
			continue;
		}
		slots.splice(bestIdx, 1);
		suppressed += 1;
	}
	return { kept, suppressed };
}
