/**
 * tsconfig discovery helpers used by the `call_sites_with_arg` tool.
 *
 * Pure module: no LSP, no globals, no module-level mutable state, no I/O
 * outside the discovery operations these helpers explicitly perform.
 *
 * Implementation details:
 * - Helpers are async (return Promises) and use `await Bun.file(...)`
 *   without an `existsSync` precheck.
 * - `findRootTsconfigsForWorkspace` skips `tsconfig.tsbuildinfo`
 *   artifacts (TS build-output sidecars) explicitly, and sorts
 *   canonical-name first (`tsconfig.json` before any sibling tsconfigs).
 * - The coverage check only answers whether the file is in
 *   `parsed.fileNames`; it omits reason text and exclude-pattern
 *   explanations.
 */

import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import * as ts from "typescript";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const IS_WIN32 = process.platform === "win32";

/**
 * Normalize a path the same way TypeScript does internally — absolute,
 * forward-slash separated, lowercased on win32 (case-insensitive FS).
 */
function normalizePath(abs: string): string {
	const resolved = path.resolve(abs).split(path.sep).join("/");
	return IS_WIN32 ? resolved.toLowerCase() : resolved;
}

/** Sort comparator: `tsconfig.json` first, then alphabetic by basename. */
function canonicalTsconfigOrder(a: string, b: string): number {
	const aIsCanonical = path.basename(a) === "tsconfig.json";
	const bIsCanonical = path.basename(b) === "tsconfig.json";
	if (aIsCanonical && !bIsCanonical) return -1;
	if (!aIsCanonical && bIsCanonical) return 1;
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

/** True when `name` matches the `tsconfig*.json` pattern, excluding artifacts. */
function isTsconfigEntry(name: string): boolean {
	if (!/^tsconfig.*\.json$/.test(name)) return false;
	if (name === "tsconfig.tsbuildinfo") return false;
	return true;
}

/**
 * Parse `tsconfigPath` and return whether `parsed.fileNames` include
 * `targetNorm` (already normalized via {@link normalizePath}). Returns
 * `false` on parse error or unreadable tsconfig — discovery is best-effort.
 */
function tsconfigCovers(tsconfigPath: string, targetNorm: string): boolean {
	const tsPath = tsconfigPath.split(path.sep).join("/");
	const read = ts.readConfigFile(tsPath, ts.sys.readFile);
	if (read.error || !read.config) return false;
	const host: ts.ParseConfigHost = {
		useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
		readDirectory: ts.sys.readDirectory,
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
	};
	const parsed = ts.parseJsonConfigFileContent(read.config, host, path.dirname(tsPath));
	for (const f of parsed.fileNames) {
		if (normalizePath(f) === targetNorm) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Walk upward from the directory containing `absFile` looking for the
 * nearest `tsconfig.json`. Stops at the filesystem root. Returns `null`
 * when nothing is found.
 */
export async function findNearestTsconfig(absFile: string): Promise<string | null> {
	let dir = path.dirname(path.resolve(absFile));
	const root = path.parse(dir).root;
	while (dir && dir !== root) {
		const candidate = path.join(dir, "tsconfig.json");
		try {
			await Bun.file(candidate).text();
			return candidate;
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/**
 * Enumerate `tsconfig*.json` files at the workspace root (non-recursive),
 * excluding `tsconfig.tsbuildinfo` build-output artifacts. Returns
 * absolute paths sorted with the canonical `tsconfig.json` first, then
 * remaining tsconfigs alphabetically.
 *
 * Returns `[]` when `workspaceRoot` is missing or unreadable.
 */
export async function findRootTsconfigsForWorkspace(workspaceRoot: string): Promise<string[]> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(workspaceRoot, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const matches: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (!isTsconfigEntry(entry.name)) continue;
		matches.push(path.join(workspaceRoot, entry.name));
	}
	matches.sort(canonicalTsconfigOrder);
	return matches;
}

/**
 * Among the workspace-root tsconfigs, return those whose
 * `parsed.fileNames` (resolved by `ts.parseJsonConfigFileContent`)
 * include `absFile`. Path comparison is case-insensitive on win32 and
 * case-sensitive elsewhere, matching TypeScript's own rules.
 *
 * Used by `call_sites_with_arg` when the input restricts results
 * to a specific path.
 */
export async function findCoveringTsconfigs(absFile: string, workspaceRoot: string): Promise<string[]> {
	const candidates = await findRootTsconfigsForWorkspace(workspaceRoot);
	const targetNorm = normalizePath(absFile);
	const covering: string[] = [];
	for (const cfg of candidates) {
		if (tsconfigCovers(cfg, targetNorm)) covering.push(cfg);
	}
	covering.sort(canonicalTsconfigOrder);
	return covering;
}
