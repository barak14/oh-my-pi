/**
 * references-context — surround a Location with N lines of context.
 *
 * For markdown files the result is rendered as citing-prose blocks. For
 * code files it surfaces ±N
 * source lines.
 */

import { isEnoent } from "@oh-my-pi/pi-utils";
import type { Location } from "./types";
import { uriToFile } from "./utils";

export interface ContextLine {
	/** 1-based line number. */
	line: number;
	/** Verbatim content of the line. */
	text: string;
	/** True when this is the matched reference line (the "hit"). */
	isHit: boolean;
}

export interface ReferenceWithContext {
	location: Location;
	/** Absolute file path. */
	file: string;
	/** True when the file ended in `.md` / `.markdown`. */
	isMarkdown: boolean;
	/**
	 * ±N lines of surrounding content, ordered by line number ascending.
	 * Empty when the file could not be read.
	 */
	context: ContextLine[];
}

const DEFAULT_CONTEXT_LINES = 2;
const MAX_CONTEXT_LINES = 5;

/**
 * Resolve a `with_context` schema value to a concrete N within [1, 5].
 * `false`/undefined returns null (no context).
 */
export function resolveContextLines(value: boolean | number | undefined): number | null {
	if (value === undefined || value === false) return null;
	if (value === true) return DEFAULT_CONTEXT_LINES;
	if (!Number.isFinite(value) || value < 1) return null;
	return Math.min(MAX_CONTEXT_LINES, Math.floor(value));
}

function isMarkdownPath(filePath: string): boolean {
	return /\.(md|markdown)$/i.test(filePath);
}

/**
 * Read ±N lines around `line1` (1-based) from a file, returning
 * structured `ContextLine` rows. Returns an empty array on missing /
 * unreadable files.
 */
export async function readContextLinesForLocation(location: Location, contextLines: number): Promise<ContextLine[]> {
	const filePath = uriToFile(location.uri);
	let content: string;
	try {
		content = await Bun.file(filePath).text();
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const fileLines = content.split("\n");
	const hitIdx0 = location.range.start.line; // 0-based
	const start0 = Math.max(0, hitIdx0 - contextLines);
	const end0 = Math.min(fileLines.length - 1, hitIdx0 + contextLines);
	const out: ContextLine[] = [];
	for (let i = start0; i <= end0; i++) {
		out.push({ line: i + 1, text: fileLines[i] ?? "", isHit: i === hitIdx0 });
	}
	return out;
}

/**
 * Enrich every Location with ±N lines of context.
 */
export async function enrichWithContext(
	locations: readonly Location[],
	contextLines: number,
): Promise<ReferenceWithContext[]> {
	const enriched = await Promise.all(
		locations.map(async loc => {
			const file = uriToFile(loc.uri);
			const context = await readContextLinesForLocation(loc, contextLines);
			return {
				location: loc,
				file,
				isMarkdown: isMarkdownPath(file),
				context,
			};
		}),
	);
	return enriched;
}
