/**
 * Class-FQN indexer — walk Java + Kotlin source trees, parse each
 * file's package + top-level type declarations, build the cross-tree
 * FQN map.
 *
 * Supports MULTIPLE indexed roots in a single index — each root becomes
 * a `rootLabel` on entries so callers can tell which tree a hit came
 * from (gradle app vs. AOSP framework).
 *
 * Honours `.omp/scope.yaml` indexedRoots / skipRoots filtering. When
 * `indexedRoots` is null, the whole workspace is treated as a single
 * root labelled `.`.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { parseClassFile } from "./parser";
import type { ClassIndex, ClassIndexDiagnostic, ClassIndexEntry, ClassIndexerConfig } from "./types";

export type {
	ClassIndex,
	ClassIndexDiagnostic,
	ClassIndexEntry,
	ClassIndexerConfig,
} from "./types";

const SOURCE_GLOBS: readonly string[] = ["*.java", "*.kt"];
const DEFAULT_ROOT_LABEL = ".";

export async function buildClassIndex(config: ClassIndexerConfig, signal?: AbortSignal): Promise<ClassIndex> {
	const start = Date.now();
	const index: ClassIndex = {
		byFqn: new Map(),
		bySimpleName: new Map(),
		entries: [],
		diagnostics: [],
		stats: { filesScanned: 0, typesIndexed: 0, durationMs: 0, rootsSkipped: 0 },
	};

	const allFiles = await listSourceFiles(config.workspaceRoot, signal);
	const normSkip = config.skipRoots?.map(normalizeScopeRoot) ?? null;
	const roots = config.indexedRoots && config.indexedRoots.length > 0 ? config.indexedRoots : null;

	if (roots) {
		// Stat each root to count missing roots and surface in stats.
		for (const root of roots) {
			const norm = normalizeScopeRoot(root);
			if (norm === "") continue;
			try {
				await fs.stat(path.join(config.workspaceRoot, norm));
			} catch (err) {
				if (isEnoent(err)) {
					index.stats.rootsSkipped++;
					continue;
				}
				throw err;
			}
		}

		for (const root of roots) {
			if (signal?.aborted) break;
			const norm = normalizeScopeRoot(root);
			const filtered = allFiles.filter(rel => {
				const r = normalizeRel(rel);
				const inRoot = norm === "" || r === norm || r.startsWith(`${norm}/`);
				if (!inRoot) return false;
				if (normSkip && normSkip.length > 0) {
					const skipped = normSkip.some(s => s !== "" && (r === s || r.startsWith(`${s}/`)));
					if (skipped) return false;
				}
				return true;
			});
			for (const rel of filtered) {
				if (signal?.aborted) break;
				await ingest(rel, root, config.workspaceRoot, index);
			}
		}
	} else {
		const filtered = allFiles.filter(rel => {
			const r = normalizeRel(rel);
			if (normSkip && normSkip.length > 0) {
				const skipped = normSkip.some(s => s !== "" && (r === s || r.startsWith(`${s}/`)));
				if (skipped) return false;
			}
			return true;
		});
		for (const rel of filtered) {
			if (signal?.aborted) break;
			await ingest(rel, DEFAULT_ROOT_LABEL, config.workspaceRoot, index);
		}
	}

	index.entries.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
	index.stats.durationMs = Date.now() - start;
	return index;
}

async function ingest(rel: string, rootLabel: string, workspaceRoot: string, index: ClassIndex): Promise<void> {
	const abs = path.isAbsolute(rel) ? rel : path.join(workspaceRoot, rel);
	let text: string;
	try {
		text = await Bun.file(abs).text();
	} catch (err) {
		if (isEnoent(err)) return;
		const diag: ClassIndexDiagnostic = {
			severity: "warning",
			file: rel,
			message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
		};
		index.diagnostics.push(diag);
		return;
	}
	const normalized = normalizeRel(path.relative(workspaceRoot, abs));
	const parsed = parseClassFile(text, abs);
	index.stats.filesScanned++;
	for (const decl of parsed.decls) {
		const fqn = parsed.packageName ? `${parsed.packageName}.${decl.name}` : decl.name;
		const entry: ClassIndexEntry = {
			fqn,
			simpleName: decl.name,
			packageName: parsed.packageName,
			file: normalized,
			rootLabel,
			kind: decl.kind,
			language: parsed.language,
			line: decl.line,
			col: decl.col,
		};
		index.entries.push(entry);
		pushUnique(index.byFqn, fqn, entry);
		pushUnique(index.bySimpleName, decl.name, entry);
		index.stats.typesIndexed++;
	}
}

function pushUnique<K>(map: Map<K, ClassIndexEntry[]>, key: K, value: ClassIndexEntry): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

async function listSourceFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	for (const glob of SOURCE_GLOBS) {
		try {
			await grep(
				{
					pattern: ".",
					path: cwd,
					glob,
					mode: GrepOutputMode.FilesWithMatches,
					gitignore: true,
					hidden: false,
					signal,
				},
				(err, match) => {
					if (err) return;
					if (match.path) seen.add(match.path);
				},
			);
		} catch {
			// Ignore — empty workspaces / unreadable dirs surface as no matches.
		}
	}
	return Array.from(seen).sort();
}

function normalizeScopeRoot(root: string): string {
	let r = root.split(path.sep).join("/").trim();
	if (r === "." || r === "./") return "";
	if (r.startsWith("./")) r = r.slice(2);
	if (r.endsWith("/")) r = r.slice(0, -1);
	return r;
}

function normalizeRel(rel: string): string {
	return rel.split(path.sep).join("/");
}
