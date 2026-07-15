/**
 * `compile_commands.json` reader for clangd-style compilation databases.
 *
 * Powers the "symbol exists in workspace but isn't in clangd's index"
 * gap hint surfaced by `lsp workspace-symbol`.
 *
 * Three layers:
 *   1. `parseClangdCompilationDatabase` — read `<root>/.clangd` YAML
 *      and resolve `CompilationDatabase:` to an absolute compdb path.
 *   2. `findCompileCommandsPath` — search order: `.clangd` directive,
 *      workspace root, `build/` subdir.
 *   3. `loadCompileCommandsIndex` — parse `compile_commands.json` into
 *      an absolute-path Set, cached by path + mtime.
 *
 * Plus `findIncludingTUs` — for an edited C/C++ header, return TUs
 * whose source includes it (literal-substring match on `#include`).
 *
 * Out of scope (v1):
 *   - `.clangd` `If:` conditional blocks / multi-document YAML.
 *   - Walking nested build dirs beyond `build/`.
 *   - `clang -MM` proper include resolution.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import type { CompileCommand, CompileCommandsIndex } from "./types";

interface CachedIndex {
	value: CompileCommandsIndex;
}

const cache = new Map<string, CachedIndex>();

/**
 * Read `<workspaceRoot>/.clangd` (if present), parse it as YAML, and
 * resolve a `CompilationDatabase:` directive into an absolute
 * `compile_commands.json` path. Returns null on any failure shape
 * (missing `.clangd`, malformed YAML, missing key, missing target).
 */
export async function parseClangdCompilationDatabase(workspaceRoot: string): Promise<string | null> {
	const clangdPath = path.join(workspaceRoot, ".clangd");
	let raw: string;
	try {
		raw = await Bun.file(clangdPath).text();
	} catch (err) {
		if (!isEnoent(err)) return null;
		return null;
	}

	let parsed: unknown;
	try {
		parsed = YAML.parse(raw);
	} catch {
		return null;
	}

	if (parsed === null || typeof parsed !== "object") return null;
	const compdbRaw = (parsed as { CompilationDatabase?: unknown }).CompilationDatabase;
	if (typeof compdbRaw !== "string" || compdbRaw.length === 0) return null;

	const resolved = path.isAbsolute(compdbRaw) ? compdbRaw : path.join(workspaceRoot, compdbRaw);

	let stat: Awaited<ReturnType<typeof fs.stat>>;
	try {
		stat = await fs.stat(resolved);
	} catch {
		return null;
	}

	const target = stat.isDirectory() ? path.join(resolved, "compile_commands.json") : resolved;
	try {
		await fs.access(target);
	} catch {
		return null;
	}
	return target;
}

/**
 * Search the workspace for a `compile_commands.json`. Order:
 *   1. `<workspaceRoot>/.clangd` `CompilationDatabase:` directive.
 *   2. `<workspaceRoot>/compile_commands.json`.
 *   3. `<workspaceRoot>/build/compile_commands.json`.
 */
export async function findCompileCommandsPath(workspaceRoot: string): Promise<string | null> {
	const fromClangd = await parseClangdCompilationDatabase(workspaceRoot);
	if (fromClangd !== null) return fromClangd;

	const candidates = [
		path.join(workspaceRoot, "compile_commands.json"),
		path.join(workspaceRoot, "build", "compile_commands.json"),
	];
	for (const candidate of candidates) {
		try {
			await fs.access(candidate);
			return candidate;
		} catch {
			// continue
		}
	}
	return null;
}

/**
 * Load and parse a `compile_commands.json`. Cached by absolute-path +
 * mtime; second call without an mtime change returns the same instance.
 * Returns null when the file is missing, unreadable, or unparseable.
 */
export async function loadCompileCommandsIndex(absPath: string): Promise<CompileCommandsIndex | null> {
	let stat: Awaited<ReturnType<typeof fs.stat>>;
	try {
		stat = await fs.stat(absPath);
	} catch {
		return null;
	}
	const cached = cache.get(absPath);
	if (cached !== undefined && cached.value.mtimeMs === stat.mtimeMs) {
		return cached.value;
	}

	let raw: string;
	try {
		raw = await Bun.file(absPath).text();
	} catch {
		return null;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;

	const files = new Set<string>();
	for (const entry of parsed as CompileCommand[]) {
		if (typeof entry?.file !== "string") continue;
		const dir = typeof entry.directory === "string" ? entry.directory : "";
		files.add(dir ? path.resolve(dir, entry.file) : path.resolve(entry.file));
	}

	const value: CompileCommandsIndex = { path: absPath, files, mtimeMs: stat.mtimeMs };
	cache.set(absPath, { value });
	return value;
}

/** Test-only cache reset. */
export function _resetCompileCommandsCacheForTests(): void {
	cache.clear();
}

// ---------------------------------------------------------------------------
// Header-importer enumeration
// ---------------------------------------------------------------------------

interface FindIncludingTUsOptions {
	maxTUs?: number;
	readFile?: (path: string) => Promise<string | null>;
}

/**
 * For an edited C/C++ header, return TUs from `compdbIndex` whose
 * source contains an `#include` directive matching the header's
 * basename or a path-tail. Capped at `opts.maxTUs ?? 32`.
 */
export async function findIncludingTUs(
	compdbIndex: ReadonlySet<string>,
	headerPath: string,
	opts: FindIncludingTUsOptions = {},
): Promise<string[]> {
	const maxTUs = opts.maxTUs ?? 32;
	const readFile = opts.readFile ?? defaultReadFile;

	const absHeader = path.resolve(headerPath);
	const basename = absHeader.split(/[\\/]/).pop() ?? absHeader;
	if (basename.length === 0) return [];

	const tails = buildIncludeTails(absHeader);
	const includeRegex = buildIncludeRegex(basename, tails);

	const results: string[] = [];
	const seen = new Set<string>();

	for (const tuPath of compdbIndex) {
		if (results.length >= maxTUs) break;
		if (seen.has(tuPath)) continue;
		seen.add(tuPath);

		const content = await readFile(tuPath);
		if (content === null) continue;
		if (includeRegex.test(content)) results.push(tuPath);
	}

	return results;
}

function buildIncludeTails(absPath: string): string[] {
	const parts = absPath.split(/[\\/]/).filter(p => p.length > 0);
	if (parts.length <= 1) return [];
	const tails: string[] = [];
	for (let i = parts.length - 2; i >= 1; i--) {
		tails.push(parts.slice(i).join("/"));
	}
	return tails;
}

function buildIncludeRegex(basename: string, tails: readonly string[]): RegExp {
	const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const alternatives = [basename, ...tails].map(escapeRegex);
	const inner = alternatives.join("|");
	return new RegExp(String.raw`^[ \t]*#[ \t]*include[ \t]*(?:"[^"]*?(?:${inner})"|<[^>]*?(?:${inner})>)`, "m");
}

async function defaultReadFile(filePath: string): Promise<string | null> {
	try {
		return await Bun.file(filePath).text();
	} catch {
		return null;
	}
}
