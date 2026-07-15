/**
 * Android.bp / Android.mk module indexer.
 *
 * Walks the workspace via pi-natives `grep` (gitignore-aware), parses
 * each `Android.bp` and `Android.mk`, and builds a name → ModuleEntry
 * map for `find_module` lookups and the build-graph layer.
 *
 * Honours `.omp/scope.yaml` for indexedRoots / skipRoots filtering. The
 * `nodeKind` discriminator is populated here so consumers pull a
 * fully-classified entry from the index.
 *
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { parseAndroidMk } from "./mk-parser";
import { parseAndroidBp } from "./parser";
import { type BpModule, type MkModule, type ModuleEntry, type ModuleIndex, moduleNodeKind } from "./types";

export interface BpIndexerConfig {
	workspaceRoot: string;
	indexedRoots: string[] | null;
	skipRoots: string[] | null;
}

export async function buildModuleIndex(config: BpIndexerConfig, signal?: AbortSignal): Promise<ModuleIndex> {
	const start = Date.now();
	const index: ModuleIndex = {
		byName: new Map(),
		duplicates: new Map(),
		entries: [],
		diagnostics: [],
		stats: { bpFiles: 0, mkFiles: 0, modules: 0, durationMs: 0, rootsSkipped: 0 },
	};

	const allFiles = await listBuildFiles(config.workspaceRoot, signal);
	const filtered = applyScopeFilter(allFiles, config.indexedRoots, config.skipRoots);

	// Track root-availability for diagnostics: indexedRoots that resolve
	// to a missing dir count as `rootsSkipped`.
	if (config.indexedRoots) {
		for (const root of config.indexedRoots) {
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
	}

	for (const rel of filtered) {
		if (signal?.aborted) break;
		const abs = path.isAbsolute(rel) ? rel : path.join(config.workspaceRoot, rel);
		let text: string;
		try {
			text = await Bun.file(abs).text();
		} catch (err) {
			if (isEnoent(err)) continue;
			index.diagnostics.push({
				severity: "warning",
				file: rel,
				message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
			});
			continue;
		}

		const normalized = normalizeRel(path.relative(config.workspaceRoot, abs));
		const basename = path.basename(abs);
		if (basename === "Android.bp") {
			index.stats.bpFiles++;
			const result = parseAndroidBp(text, normalized);
			for (const m of result.file.modules) registerBpModule(normalized, m, index);
			for (const d of result.file.diagnostics) {
				if (d.severity === "error") {
					index.diagnostics.push({
						severity: "error",
						file: normalized,
						message: `${d.message} (line ${d.line}, col ${d.col})`,
					});
				}
			}
		} else if (basename === "Android.mk") {
			index.stats.mkFiles++;
			const result = parseAndroidMk(text, normalized);
			for (const m of result.modules) registerMkModule(normalized, m, index);
		}
	}

	index.entries.sort((a, b) => {
		if (a.file !== b.file) return a.file < b.file ? -1 : 1;
		return a.line - b.line;
	});

	index.stats.durationMs = Date.now() - start;
	return index;
}

function registerBpModule(file: string, m: BpModule, index: ModuleIndex): void {
	if (!m.name) return;
	const entry: ModuleEntry = {
		name: m.name,
		type: m.type,
		file,
		line: m.line,
		col: m.col,
		source: "bp",
		nodeKind: moduleNodeKind("bp", m.type),
	};
	insertEntry(entry, index);
}

function registerMkModule(file: string, m: MkModule, index: ModuleIndex): void {
	const entry: ModuleEntry = {
		name: m.name,
		type: m.buildType,
		file,
		line: m.line,
		col: m.col,
		source: "mk",
		nodeKind: moduleNodeKind("mk", m.buildType),
	};
	insertEntry(entry, index);
}

function insertEntry(entry: ModuleEntry, index: ModuleIndex): void {
	index.entries.push(entry);
	index.stats.modules++;
	const existing = index.byName.get(entry.name);
	if (!existing) {
		index.byName.set(entry.name, entry);
		return;
	}
	const dups = index.duplicates.get(entry.name);
	if (dups) {
		dups.push(entry);
	} else {
		index.duplicates.set(entry.name, [existing, entry]);
	}
}

async function listBuildFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	for (const glob of ["Android.bp", "Android.mk"]) {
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
			// Ignore — empty workspaces / unreadable dirs surface as no
			// matches for the build-file glob.
		}
	}
	return Array.from(seen).sort();
}

function applyScopeFilter(files: string[], indexedRoots: string[] | null, skipRoots: string[] | null): string[] {
	if (!indexedRoots && !skipRoots) return files;
	const normIndexed = indexedRoots?.map(normalizeScopeRoot) ?? null;
	const normSkip = skipRoots?.map(normalizeScopeRoot) ?? null;
	return files.filter(rel => {
		const norm = rel.split(path.sep).join("/");
		if (normIndexed && normIndexed.length > 0) {
			const inScope = normIndexed.some(root => root === "" || norm === root || norm.startsWith(`${root}/`));
			if (!inScope) return false;
		}
		if (normSkip && normSkip.length > 0) {
			const skipped = normSkip.some(root => root !== "" && (norm === root || norm.startsWith(`${root}/`)));
			if (skipped) return false;
		}
		return true;
	});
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
