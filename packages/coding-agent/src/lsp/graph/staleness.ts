/**
 * Staleness signal for the live code graph: compare
 * `graphify-out/manifest.json` mtime to `git status --porcelain` output and
 * report uncommitted code-file edits and untracked code files. Pure module —
 * the renderer attaches the result to graph queries.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { status } from "../../utils/git";

/**
 * Code-file extensions mirrored from graphify's AST extraction set. Only
 * working-tree changes to these files invalidate the graph.
 */
const CODE_EXTENSIONS = new Set([
	".py",
	".js",
	".jsx",
	".ts",
	".tsx",
	".mjs",
	".cjs",
	".go",
	".rs",
	".java",
	".kt",
	".kts",
	".swift",
	".rb",
	".php",
	".cs",
	".cpp",
	".cc",
	".cxx",
	".c",
	".h",
	".hpp",
	".hxx",
]);

const MAX_CHANGED_FILES = 10;

const STALENESS_HINT =
	"Graph reflects last commit; for live-fresh queries use lsp references / lsp definition, or `git commit` then re-query.";

/**
 * Result of {@link checkStaleness}.
 *
 * - `fresh`: working tree has no code-file edits since the manifest mtime.
 * - `uncommitted-edits`: at least one code file has been modified after the
 *   manifest mtime, or untracked code files exist. `changedFiles` is capped
 *   at 10 entries; `truncated` is true and `hint` includes "...and N more"
 *   when more changes exist.
 * - `unknown`: manifest is missing or `git status` failed (e.g. not a git repo).
 */
export type Staleness =
	| { kind: "fresh" }
	| { kind: "uncommitted-edits"; changedFiles: string[]; truncated: boolean; hint: string }
	| { kind: "unknown"; reason: string };

interface PorcelainEntry {
	path: string;
	untracked: boolean;
}

/**
 * Compare `graphify-out/manifest.json` mtime against the working tree and
 * report whether the graph is stale relative to uncommitted code edits.
 *
 * Returns `{ kind: "unknown" }` when the manifest is missing or `git status`
 * fails; `{ kind: "fresh" }` when the working tree has no code-file edits
 * after manifest mtime; otherwise `{ kind: "uncommitted-edits", ... }` with
 * the (truncated) list of changed paths and a hint pointing the caller at
 * live LSP queries.
 */
export async function checkStaleness(cwd: string): Promise<Staleness> {
	const manifestPath = path.join(cwd, "graphify-out", "manifest.json");
	let manifestMtime: number;
	try {
		const st = await fs.stat(manifestPath);
		manifestMtime = st.mtimeMs;
	} catch (err) {
		if (isEnoent(err)) {
			return { kind: "unknown", reason: "graphify-out/manifest.json missing" };
		}
		const msg = err instanceof Error ? err.message : String(err);
		return { kind: "unknown", reason: `manifest stat failed: ${msg}` };
	}

	let porcelain: string;
	try {
		porcelain = await status(cwd);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { kind: "unknown", reason: `git status failed: ${msg}` };
	}

	const entries = parsePorcelain(porcelain).filter(e => isCodeFile(e.path));
	const changed: string[] = [];
	for (const entry of entries) {
		if (entry.untracked) {
			changed.push(entry.path);
			continue;
		}
		try {
			const st = await fs.stat(path.join(cwd, entry.path));
			if (st.mtimeMs > manifestMtime) changed.push(entry.path);
		} catch (err) {
			if (isEnoent(err)) continue; // Deleted file; staleness check has no path to inspect.
			const msg = err instanceof Error ? err.message : String(err);
			logger.debug("staleness: stat failed", { path: entry.path, error: msg });
		}
	}

	if (changed.length === 0) return { kind: "fresh" };

	const truncated = changed.length > MAX_CHANGED_FILES;
	const list = truncated ? changed.slice(0, MAX_CHANGED_FILES) : changed;
	const hint = truncated ? `${STALENESS_HINT} ...and ${changed.length - MAX_CHANGED_FILES} more` : STALENESS_HINT;
	return { kind: "uncommitted-edits", changedFiles: list, truncated, hint };
}

function isCodeFile(p: string): boolean {
	const dot = p.lastIndexOf(".");
	if (dot < 0) return false;
	return CODE_EXTENSIONS.has(p.slice(dot).toLowerCase());
}

/**
 * Parse `git status --porcelain=v1` output into per-file entries.
 *
 * Format: `XY<space><path>` per line, where `X` is the index status and `Y`
 * the working-tree status. `??` marks untracked files. Renames and copies
 * appear as `R  old -> new` (or `C  old -> new`) — both old and new paths
 * are emitted. Paths containing special characters are C-quoted by git.
 */
function parsePorcelain(text: string): PorcelainEntry[] {
	const entries: PorcelainEntry[] = [];
	for (const raw of text.split("\n")) {
		if (raw.length < 4) continue;
		const xy = raw.slice(0, 2);
		const rest = raw.slice(3);
		const untracked = xy === "??";
		const isRename = xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C";
		if (isRename) {
			const renamed = parseRenamePaths(rest);
			if (renamed) {
				for (const p of renamed) entries.push({ path: p, untracked: false });
				continue;
			}
		}
		entries.push({ path: unquotePath(rest), untracked });
	}
	return entries;
}

function parseRenamePaths(rest: string): string[] | null {
	const arrowIdx = rest.indexOf(" -> ");
	if (arrowIdx < 0) return null;
	const oldPath = unquotePath(rest.slice(0, arrowIdx));
	const newPath = unquotePath(rest.slice(arrowIdx + 4));
	return [oldPath, newPath];
}

const ESCAPE_MAP: Record<string, string> = {
	n: "\n",
	t: "\t",
	r: "\r",
	'"': '"',
	"\\": "\\",
};

/**
 * Decode git's C-style quoted path (used when `core.quotePath` is on and
 * the path contains special characters). Returns the input unchanged when
 * not quoted.
 */
function unquotePath(s: string): string {
	if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
	const inner = s.slice(1, -1);
	let out = "";
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch !== "\\" || i + 1 >= inner.length) {
			out += ch;
			continue;
		}
		const next = inner[i + 1];
		const mapped = ESCAPE_MAP[next];
		if (mapped !== undefined) {
			out += mapped;
			i++;
			continue;
		}
		// Octal escape \nnn (three digits).
		if (/^[0-7]$/.test(next) && i + 3 < inner.length) {
			const oct = inner.slice(i + 1, i + 4);
			if (/^[0-7]{3}$/.test(oct)) {
				out += String.fromCharCode(parseInt(oct, 8));
				i += 3;
				continue;
			}
		}
		out += next;
		i++;
	}
	return out;
}
