/**
 * AIDL `.aidl` workspace scanner.
 *
 * Walks the workspace for `.aidl` files via pi-natives `grep`
 * (gitignore-aware; same probe trick HIDL/gRPC use), parses each via
 * `parser.ts`, and keys the results by interface / parcelable FQN +
 * short name for the resolver and runners.
 *
 * Honours `.omp/scope.yaml` when present (filters indexedRoots /
 * skipRoots post-hoc). Cached per-`cwd` via `protocol/indexer-cache`,
 * invalidated by writethrough on any `.aidl` change.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { getOrCompute } from "../indexer-cache";
import { loadScopeOverride } from "../scope-config";
import {
	type AidlDeclaration,
	type AidlFile,
	type AidlInterface,
	type AidlParcelableForward,
	parseAidl,
} from "./parser";

const AIDL_EXTENSIONS: readonly string[] = [".aidl"];

export interface AidlIndexEntry {
	/** Workspace-relative path with forward slashes. */
	file: string;
	parsed: AidlFile;
}

export interface AidlIndexDiagnostic {
	severity: "warning" | "error";
	file: string;
	message: string;
}

export interface AidlIndex {
	/** FQN → owning entry. Last write wins on collision. */
	byFqn: Map<string, AidlIndexEntry>;
	/** Short name → entries declaring that name (length>1 ⇒ ambiguous). */
	byShortName: Map<string, AidlIndexEntry[]>;
	entries: AidlIndexEntry[];
	diagnostics: AidlIndexDiagnostic[];
	stats: {
		filesScanned: number;
		interfaces: number;
		parcelables: number;
	};
}

/**
 * Cache-backed entry point. Subsequent calls for the same `cwd` reuse
 * the parsed index until a `.aidl` writethrough invalidates it.
 */
export async function getAidlIndex(cwd: string, signal: AbortSignal | undefined): Promise<AidlIndex> {
	return getOrCompute(cwd, "aidl", "aidl-index", async () => {
		const value = await buildAidlIndex(cwd, signal);
		return { value, watchedExtensions: AIDL_EXTENSIONS };
	});
}

async function buildAidlIndex(cwd: string, signal: AbortSignal | undefined): Promise<AidlIndex> {
	const index: AidlIndex = {
		byFqn: new Map(),
		byShortName: new Map(),
		entries: [],
		diagnostics: [],
		stats: { filesScanned: 0, interfaces: 0, parcelables: 0 },
	};

	const override = await loadScopeOverride(cwd);
	const indexedRoots = override?.indexedRoots ?? null;
	const skipRoots = override?.skipRoots ?? null;

	const allFiles = await listAidlFiles(cwd, signal);
	const filtered = applyScopeFilter(allFiles, indexedRoots, skipRoots);

	for (const rel of filtered) {
		if (signal?.aborted) break;
		const abs = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
		let text: string;
		try {
			text = await fs.readFile(abs, "utf8");
		} catch (err) {
			index.diagnostics.push({
				severity: "warning",
				file: rel,
				message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
			});
			continue;
		}
		const result = parseAidl(text, normalizeRel(rel));
		const parsed = result.file;
		for (const d of parsed.diagnostics) {
			if (d.severity === "error") {
				index.diagnostics.push({
					severity: "error",
					file: `${rel}:${d.line}`,
					message: d.message,
				});
			}
		}
		const entry: AidlIndexEntry = { file: normalizeRel(rel), parsed };
		index.entries.push(entry);
		index.stats.filesScanned++;
		for (const decl of parsed.declarations) {
			index.byFqn.set(decl.fqn, entry);
			const bucket = index.byShortName.get(decl.name) ?? [];
			bucket.push(entry);
			index.byShortName.set(decl.name, bucket);
			if (isInterface(decl)) index.stats.interfaces++;
			else if (isParcelable(decl)) index.stats.parcelables++;
		}
	}

	index.entries.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	return index;
}

function isInterface(d: AidlDeclaration): d is AidlInterface {
	return d.kind === "interface";
}
function isParcelable(d: AidlDeclaration): d is AidlParcelableForward {
	return d.kind === "parcelable-forward";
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

async function listAidlFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	try {
		await grep(
			{
				pattern: ".",
				path: cwd,
				glob: "*.aidl",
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
		return [];
	}
	return Array.from(seen).sort();
}

/**
 * Adapter view that exposes the AidlIndex through the
 * `resolver.AidlIndexView` contract.
 */
export function toAidlIndexView(index: AidlIndex): {
	byFqn: Map<string, AidlFile>;
	byShortName: Map<string, AidlFile[]>;
} {
	const byFqn = new Map<string, AidlFile>();
	for (const [fqn, entry] of index.byFqn) byFqn.set(fqn, entry.parsed);
	const byShortName = new Map<string, AidlFile[]>();
	for (const [name, entries] of index.byShortName) {
		byShortName.set(
			name,
			entries.map(e => e.parsed),
		);
	}
	return { byFqn, byShortName };
}
