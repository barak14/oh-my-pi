/**
 * Honors VS Code `files.exclude` / `search.exclude` for a workspace root.
 *
 * Effective excludes merge two sources (later wins on key conflict): any
 * `*.code-workspace` at the root (or its parent) whose `folders` resolve to this
 * root, then `<root>/.vscode/settings.json`. A glob value of `false` un-excludes
 * a default; a truthy value (`true` or a `{ when }` object) excludes.
 *
 * `files.exclude` hides from the explorer tree and fuzzy-open; search hides the
 * union of `files.exclude` and `search.exclude` (VS Code's rule). pi-natives has
 * no exclude-glob input, so matching happens here, after the gitignore-aware
 * walk, against the entry's root-relative forward-slashed path.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseJsonc } from "./jsonc";

export interface Excludes {
	/** Globs hidden from the file tree and fuzzy-open (`files.exclude`). */
	files: string[];
	/** Globs hidden from search (`files.exclude` ∪ `search.exclude`). */
	search: string[];
}

const EMPTY: Excludes = { files: [], search: [] };

/** Cache effective excludes briefly so per-keystroke fuzzy/search don't re-stat config on every call. */
const CACHE_TTL_MS = 1500;
const cache = new Map<string, { at: number; value: Excludes }>();

function escapeRegex(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a VS Code exclude glob to an anchored RegExp. Supports `**` (any
 * depth, `**​/` spanning zero or more segments), `*` (within a segment), `?`, and
 * single-level `{a,b}` alternation.
 */
export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i += 1) {
		const c = glob[i] as string;
		if (c === "*") {
			if (glob[i + 1] === "*") {
				i += 1;
				if (glob[i + 1] === "/") {
					i += 1;
					re += "(?:.*/)?";
				} else {
					re += ".*";
				}
			} else {
				re += "[^/]*";
			}
		} else if (c === "?") {
			re += "[^/]";
		} else if (c === "{") {
			const end = glob.indexOf("}", i);
			if (end === -1) {
				re += "\\{";
			} else {
				re += `(?:${glob
					.slice(i + 1, end)
					.split(",")
					.map(escapeRegex)
					.join("|")})`;
				i = end;
			}
		} else {
			re += escapeRegex(c);
		}
	}
	return new RegExp(`^${re}$`);
}

/**
 * Build a predicate that excludes a root-relative path when it, or any of its
 * ancestor directories, matches one of the globs — so excluding a directory
 * (`platforms/aosp`) also hides everything beneath it.
 */
export function makeExcluder(globs: string[]): (relPath: string) => boolean {
	if (globs.length === 0) return () => false;
	const regexes = globs.map(globToRegExp);
	return relPath => {
		const parts = relPath.split("/");
		let prefix = "";
		for (let i = 0; i < parts.length; i += 1) {
			prefix = i === 0 ? (parts[0] as string) : `${prefix}/${parts[i]}`;
			if (regexes.some(regex => regex.test(prefix))) return true;
		}
		return false;
	};
}

function asObject(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Glob keys whose value is not `false` (VS Code un-exclude); `true` and `{ when }` both exclude. */
function activeGlobs(map: Record<string, unknown> | undefined): string[] {
	if (!map) return [];
	return Object.entries(map)
		.filter(([, value]) => value !== false && value !== undefined && value !== null)
		.map(([glob]) => glob);
}

async function readJsoncObject(filePath: string): Promise<Record<string, unknown> | undefined> {
	try {
		return asObject(parseJsonc(await fs.readFile(filePath, "utf8")));
	} catch {
		// Missing, unreadable, or malformed → treat as no settings.
		return undefined;
	}
}

/** The `settings` block of a `*.code-workspace` (at `root` or its parent) whose folders resolve to `root`. */
async function workspaceFileSettings(root: string): Promise<Record<string, unknown> | undefined> {
	const resolvedRoot = path.resolve(root);
	for (const dir of [resolvedRoot, path.dirname(resolvedRoot)]) {
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".code-workspace")) continue;
			const parsed = await readJsoncObject(path.join(dir, name));
			const folders = parsed?.folders;
			if (!Array.isArray(folders)) continue;
			const governsRoot = folders.some(folder => {
				const rel = asObject(folder)?.path;
				return typeof rel === "string" && path.resolve(dir, rel) === resolvedRoot;
			});
			if (governsRoot) return asObject(parsed?.settings) ?? {};
		}
	}
	return undefined;
}

async function readEffectiveExcludesUncached(root: string): Promise<Excludes> {
	const [workspaceSettings, folderSettings] = await Promise.all([
		workspaceFileSettings(root),
		readJsoncObject(path.join(path.resolve(root), ".vscode", "settings.json")),
	]);
	// Folder settings override the workspace file on key conflict.
	const filesMap = {
		...asObject(workspaceSettings?.["files.exclude"]),
		...asObject(folderSettings?.["files.exclude"]),
	};
	const searchMap = {
		...asObject(workspaceSettings?.["search.exclude"]),
		...asObject(folderSettings?.["search.exclude"]),
	};
	const files = activeGlobs(filesMap);
	const searchOnly = activeGlobs(searchMap);
	return { files, search: [...new Set([...files, ...searchOnly])] };
}

/** Effective excludes for `root`, memoized for a short TTL to keep interactive fuzzy/search cheap. */
export async function getExcludes(root: string): Promise<Excludes> {
	const key = path.resolve(root);
	const hit = cache.get(key);
	const now = Date.now();
	if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
	const value = await readEffectiveExcludesUncached(key).catch(() => EMPTY);
	cache.set(key, { at: now, value });
	return value;
}

/** Uncached read, for tests and callers that must see edits immediately. */
export { readEffectiveExcludesUncached as readEffectiveExcludes };
