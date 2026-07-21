/**
 * Native project-search host capability (Electron main / Node).
 *
 * Content search runs through the `@oh-my-pi/pi-natives` grep (ripgrep's engine)
 * directly in the main process — no sidecar round-trip. gitignore-aware; the
 * search root is the workspace root, so there is no client-supplied relative
 * path to escape. This is the local implementation of the `search` host
 * capability; a future remote workspace swaps a sidecar-backed impl behind the
 * same shapes.
 */
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { getExcludes, makeExcluder } from "./vscode-excludes";

/** Global cap on returned matches; keeps a broad query from flooding the UI. */
const DEFAULT_MAX_COUNT = 1000;

/** Columns beyond which a matched line is truncated for display. */
const DEFAULT_MAX_COLUMNS = 500;

/** Knobs for a {@link search} query. */
export interface SearchOptions {
	/** Filename glob filter (e.g. `"*.ts"`). */
	glob?: string;
	/** Case-insensitive match. */
	ignoreCase?: boolean;
	/** Global cap on returned matches (default {@link DEFAULT_MAX_COUNT}). */
	maxCount?: number;
	/** Truncate matched lines longer than this many columns. */
	maxColumns?: number;
}

/** One content match: file + 1-indexed line + the matched line text. */
export interface SearchMatch {
	/** Forward-slashed path relative to the search root. */
	path: string;
	/** 1-indexed line number. */
	lineNumber: number;
	/** The matched line content (may be truncated to `maxColumns`). */
	line: string;
	/** True when the line was truncated. */
	truncated: boolean;
}

/** Aggregated result of one {@link search}. */
export interface SearchResult {
	matches: SearchMatch[];
	/** Total matches across all files. */
	totalMatches: number;
	/** Number of files with at least one match. */
	filesWithMatches: number;
	/** True when the match cap stopped the search early. */
	limitReached: boolean;
}

/**
 * Search file contents under `root` for the regex `query`. Respects `.gitignore`
 * and skips dotfiles by default (a future toggle can widen this). Rejects when
 * `query` is not a valid regex — callers surface the message.
 */
export async function search(root: string, query: string, options: SearchOptions = {}): Promise<SearchResult> {
	const result = await grep({
		pattern: query,
		path: path.resolve(root),
		glob: options.glob,
		ignoreCase: options.ignoreCase,
		gitignore: true,
		hidden: false,
		mode: GrepOutputMode.Content,
		maxCount: options.maxCount ?? DEFAULT_MAX_COUNT,
		maxColumns: options.maxColumns ?? DEFAULT_MAX_COLUMNS,
	});
	const excluder = makeExcluder((await getExcludes(root)).search);
	const matches = result.matches
		.filter(match => !excluder(match.path))
		.map(match => ({
			path: match.path,
			lineNumber: match.lineNumber,
			line: match.line,
			truncated: match.truncated ?? false,
		}));
	return {
		matches,
		totalMatches: matches.length,
		filesWithMatches: new Set(matches.map(match => match.path)).size,
		limitReached: result.limitReached ?? false,
	};
}
