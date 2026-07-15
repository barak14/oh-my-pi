/**
 * Services indexer — walk the workspace for `*.rc` init scripts and vintf
 * `manifest.xml` files, parse each, and aggregate into a `ServiceIndex`
 * keyed by service / HAL name.
 *
 * Registration call-site discovery (`addService`, `BinderService::publish`,
 * `registerAsService`) is *not* done up-front — `.cpp` is too large a
 * surface to walk eagerly. The resolver does targeted scans of the source
 * dir owning the service binary, on demand. See `resolver.ts`.
 *
 * Skip rules:
 *   - `.repo/manifest.xml` (Repo's project manifest)
 *   - `prebuilts/**` (third-party dumps)
 *   - any `compatibility_matrices/` subtree (schema docs, not declarations)
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { parseInitRc } from "./init-rc-parser";
import type { HalDeclarationEntry, ParseDiagnostic, ServiceDefinitionEntry, ServiceIndex } from "./types";
import { parseVintfManifest } from "./vintf-parser";

export interface ServicesIndexerConfig {
	workspaceRoot: string;
	indexedRoots: string[] | null;
	skipRoots: string[] | null;
}

/**
 * `manifest.xml` filter — exclude `.repo/`, `prebuilts/`, every
 * `compatibility_matrices/` subtree.
 */
function isVintfManifestPath(rel: string): boolean {
	if (path.posix.basename(rel) !== "manifest.xml") return false;
	const segments = rel.split("/");
	for (const seg of segments) {
		if (seg === ".repo" || seg === "prebuilts") return false;
		if (seg === "compatibility_matrices") return false;
	}
	return true;
}

/** Init-rc match: `init.rc`, `init.<arch>.rc`, `<component>.rc` all qualify. */
function isInitRcFile(rel: string): boolean {
	return rel.endsWith(".rc");
}

function normalizeRel(rel: string): string {
	return rel.split(path.sep).join("/");
}

function pushUnique<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

/**
 * Build a `ServiceIndex` by walking the configured roots for `*.rc` and
 * `manifest.xml` files and parsing each.
 *
 * Walks the workspace via pi-natives `grep` (gitignore-aware).
 */
export async function buildServiceIndex(config: ServicesIndexerConfig, signal?: AbortSignal): Promise<ServiceIndex> {
	const start = Date.now();
	const index: ServiceIndex = {
		services: new Map(),
		hals: new Map(),
		rcFiles: [],
		manifestFiles: [],
		diagnostics: [],
		stats: {
			rcFiles: 0,
			manifestFiles: 0,
			services: 0,
			hals: 0,
			durationMs: 0,
			rootsSkipped: 0,
		},
	};

	const allFiles = await listCandidateFiles(config.workspaceRoot, signal);
	const filtered = applyScopeFilter(allFiles, config.indexedRoots, config.skipRoots);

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
		const normalized = normalizeRel(path.relative(config.workspaceRoot, abs));
		if (isInitRcFile(normalized)) {
			await ingestInitRc(abs, normalized, index);
		} else if (path.posix.basename(normalized) === "manifest.xml" && isVintfManifestPath(normalized)) {
			await ingestManifest(abs, normalized, index);
		}
	}

	index.rcFiles.sort();
	index.manifestFiles.sort();
	index.stats.services = countMapValues(index.services);
	index.stats.hals = countMapValues(index.hals);
	index.stats.durationMs = Date.now() - start;
	return index;
}

async function ingestInitRc(abs: string, relFile: string, index: ServiceIndex): Promise<void> {
	let text: string;
	try {
		text = await Bun.file(abs).text();
	} catch (err) {
		if (isEnoent(err)) return;
		index.diagnostics.push({
			severity: "warning",
			file: relFile,
			message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
		});
		return;
	}
	const parsed = parseInitRc(text, relFile);
	for (const d of parsed.diagnostics) propagateDiag(d, relFile, index);
	for (const def of parsed.services) {
		const entry: ServiceDefinitionEntry = { ...def, file: relFile };
		pushUnique(index.services, def.name, entry);
	}
	index.rcFiles.push(relFile);
	index.stats.rcFiles++;
}

async function ingestManifest(abs: string, relFile: string, index: ServiceIndex): Promise<void> {
	let text: string;
	try {
		text = await Bun.file(abs).text();
	} catch (err) {
		if (isEnoent(err)) return;
		index.diagnostics.push({
			severity: "warning",
			file: relFile,
			message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
		});
		return;
	}
	const parsed = parseVintfManifest(text, relFile);
	for (const d of parsed.diagnostics) propagateDiag(d, relFile, index);
	for (const hal of parsed.hals) {
		const entry: HalDeclarationEntry = { ...hal, file: relFile, manifestType: parsed.manifestType };
		pushUnique(index.hals, hal.name, entry);
	}
	index.manifestFiles.push(relFile);
	index.stats.manifestFiles++;
}

function propagateDiag(d: ParseDiagnostic, file: string, index: ServiceIndex): void {
	index.diagnostics.push({
		severity: d.severity,
		file: `${file}:${d.line}`,
		message: d.message,
	});
}

function countMapValues<K, V>(map: Map<K, V[]>): number {
	let n = 0;
	for (const list of map.values()) n += list.length;
	return n;
}

async function listCandidateFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	for (const glob of ["*.rc", "manifest.xml"]) {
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
			// Empty workspaces / unreadable dirs surface as no matches.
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
