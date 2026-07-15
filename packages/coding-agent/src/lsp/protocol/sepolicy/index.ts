/**
 * Sepolicy indexer — walk an AOSP tree, parse the four sepolicy file
 * shapes, and join the results into a `SepolicyIndex` the audit-analysis
 * tool can query without re-reading anything.
 *
 * File shapes ingested (by basename):
 *   - `*.te`                         → `parseTe`
 *   - `te_macros` / `te_macros*`     → `findMacros` (precedence over `.te`)
 *   - `file_contexts`                → `parseFileContexts`
 *   - `service_contexts`             → `parseServiceContexts`
 *   - `property_contexts`            → `parsePropertyContexts`
 *   - `genfs_contexts`               → `parseGenfsContexts`
 *
 * The denial parser is *not* wired in here — it consumes runtime log
 * text, not files-on-disk. Its output flows into the analyzer alongside
 * this index.
 *
 * Walk strategy: pi-natives `grep` (gitignore-aware) per glob shape.
 * Files with no extension (`file_contexts`, `te_macros`, …) are matched
 * by exact basename glob. `*.te` and `te_macros*` use prefix/suffix
 * patterns. Results are deduplicated.
 *
 * Skipped subtrees: `out/`, `build/`, `dist/`, `prebuilts/`, `.repo/`,
 * `node_modules/`, `.git/`, `.cache/` (top-level), and
 * `compatibility_matrices/` (any depth — AOSP nests it under
 * `hardware/interfaces/`).
 */

import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { parseFileContexts, parseGenfsContexts, parsePropertyContexts, parseServiceContexts } from "./contexts-parser";
import { findMacros } from "./macro-finder";
import { parseTe } from "./te-parser";
import type {
	AllowRule,
	AttributeDecl,
	ContextParseDiagnostic,
	DontauditRule,
	IndexedAllowRule,
	IndexedAttributeDecl,
	IndexedDontauditRule,
	IndexedNeverallowRule,
	IndexedTypeDecl,
	MacroFinderDiagnostic,
	NeverallowRule,
	SepolicyIndex,
	SepolicyIndexerConfig,
	TeClass,
	TeParseDiagnostic,
	TypeAttributeAssoc,
	TypeDecl,
} from "./types";

/**
 * Top-level skip subtrees. The trie is anchored at the workspace root.
 * `compatibility_matrices/` is checked separately (nested any depth).
 */
export const DEFAULT_SEPOLICY_SKIP_ROOTS: readonly string[] = [
	"out",
	"build",
	"dist",
	"prebuilts",
	".repo",
	"node_modules",
	".git",
	".cache",
];

/** Path segments that disqualify a file at any nesting depth. */
const NESTED_SKIP_SEGMENTS: ReadonlySet<string> = new Set(["compatibility_matrices"]);

/** Build a `SepolicyIndex` from every sepolicy file under `roots`. */
export async function buildSepolicyIndex(roots: string[], signal?: AbortSignal): Promise<SepolicyIndex> {
	const workspaceRoot = roots.length > 0 ? roots[0]! : process.cwd();
	const indexedRoots = roots.length > 0 ? roots.map(r => relForRoot(workspaceRoot, r)) : ["."];
	return buildSepolicyIndexFromConfig(
		{
			workspaceRoot,
			indexedRoots,
			skipRoots: [...DEFAULT_SEPOLICY_SKIP_ROOTS],
			touchPoints: [],
		},
		signal,
	);
}

/** Lower-level entry point used by the index-cache layer. */
export async function buildSepolicyIndexFromConfig(
	config: SepolicyIndexerConfig,
	signal?: AbortSignal,
): Promise<SepolicyIndex> {
	const start = Date.now();
	const index: SepolicyIndex = {
		allowsByContext: new Map(),
		neverallowsByContext: new Map(),
		dontauditsByContext: new Map(),
		allowsByTcontextClass: new Map(),
		typesByName: new Map(),
		attributesByName: new Map(),
		typeAttributeAssocs: new Map(),
		fileContexts: [],
		serviceContexts: new Map(),
		propertyContexts: [],
		genfsContexts: [],
		macros: new Map(),
		diagnostics: [],
		stats: {
			teFiles: 0,
			fileContextsLines: 0,
			serviceContextsLines: 0,
			propertyContextsLines: 0,
			genfsContextsLines: 0,
			macroDefinitions: 0,
			durationMs: 0,
		},
	};

	const allFiles = await listSepolicyFiles(config.workspaceRoot, signal);
	const filtered = applyScopeFilter(allFiles, config.indexedRoots, config.skipRoots);

	for (const rel of filtered) {
		if (signal?.aborted) break;
		const abs = path.isAbsolute(rel) ? rel : path.join(config.workspaceRoot, rel);
		const normalized = normalizeRel(path.relative(config.workspaceRoot, abs));
		// Drop nested-but-non-top-level skip subtrees.
		if (hasNestedSkipSegment(normalized)) continue;
		await ingestFile(abs, normalized, index);
	}

	index.stats.durationMs = Date.now() - start;
	return index;
}

/** Default scope. Mirrors how callers pass an AOSP root with no overrides. */
export function defaultSepolicyIndexerConfig(workspaceRoot: string): SepolicyIndexerConfig {
	return {
		workspaceRoot,
		indexedRoots: ["."],
		skipRoots: [...DEFAULT_SEPOLICY_SKIP_ROOTS],
		touchPoints: [],
	};
}

// ---------------------------------------------------------------------------
// Walk + dispatch
// ---------------------------------------------------------------------------

const SEPOLICY_GLOBS: readonly string[] = [
	"*.te",
	"te_macros*",
	"file_contexts",
	"service_contexts",
	"property_contexts",
	"genfs_contexts",
];

async function listSepolicyFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	for (const glob of SEPOLICY_GLOBS) {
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
			// Empty workspaces / unreadable dirs surface as zero matches.
		}
	}
	return Array.from(seen).sort();
}

function applyScopeFilter(files: string[], indexedRoots: string[] | null, skipRoots: string[] | null): string[] {
	const normIndexed = indexedRoots?.map(normalizeScopeRoot) ?? null;
	const normSkip = skipRoots?.map(normalizeScopeRoot) ?? null;
	if (!normIndexed && !normSkip) return files;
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

function hasNestedSkipSegment(rel: string): boolean {
	for (const seg of rel.split("/")) {
		if (NESTED_SKIP_SEGMENTS.has(seg)) return true;
	}
	return false;
}

function relForRoot(workspaceRoot: string, root: string): string {
	if (path.isAbsolute(root)) {
		const rel = path.relative(workspaceRoot, root);
		return rel === "" ? "." : rel.split(path.sep).join("/");
	}
	return root.split(path.sep).join("/");
}

async function ingestFile(abs: string, rel: string, index: SepolicyIndex): Promise<void> {
	const basename = path.basename(abs);
	let text: string;
	try {
		text = await Bun.file(abs).text();
	} catch (err) {
		if (isEnoent(err)) return;
		index.diagnostics.push({
			severity: "warning",
			file: rel,
			line: 0,
			message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
		});
		return;
	}

	// Macro precedence: any basename starting with `te_macros` is a macro
	// file. This catches `te_macros`, `te_macros_recovery`, `te_macros.te`.
	if (basename.startsWith("te_macros")) {
		ingestMacros(rel, text, index);
		return;
	}
	if (basename === "file_contexts") {
		ingestFileContexts(rel, text, index);
		return;
	}
	if (basename === "service_contexts") {
		ingestServiceContexts(rel, text, index);
		return;
	}
	if (basename === "property_contexts") {
		ingestPropertyContexts(rel, text, index);
		return;
	}
	if (basename === "genfs_contexts") {
		ingestGenfsContexts(rel, text, index);
		return;
	}
	if (basename.endsWith(".te")) {
		ingestTe(rel, text, index);
		return;
	}
}

// ---------------------------------------------------------------------------
// `.te`
// ---------------------------------------------------------------------------

function ingestTe(file: string, text: string, index: SepolicyIndex): void {
	const parsed = parseTe(text);
	index.stats.teFiles++;
	for (const d of parsed.diagnostics) propagateTeDiag(d, file, index);

	for (const rule of parsed.rules) {
		switch (rule.kind) {
			case "type":
				absorbType(rule, file, index);
				break;
			case "attribute":
				absorbAttribute(rule, file, index);
				break;
			case "typeattribute":
				absorbTypeAttribute(rule, index);
				break;
			case "allow":
				absorbAllow(rule, file, index);
				break;
			case "neverallow":
				absorbNeverallow(rule, file, index);
				break;
			case "dontaudit":
				absorbDontaudit(rule, file, index);
				break;
			case "type_transition":
			case "macro_call":
				// Macro calls are not indexed.
				break;
		}
	}
}

function absorbType(rule: TypeDecl, file: string, index: SepolicyIndex): void {
	const existing = index.typesByName.get(rule.name);
	if (existing) {
		index.diagnostics.push({
			severity: "warning",
			file,
			line: rule.line,
			message: `duplicate type '${rule.name}' (first declared at ${existing.file}:${existing.line})`,
		});
	} else {
		const indexed: IndexedTypeDecl = { ...rule, file };
		index.typesByName.set(rule.name, indexed);
	}
	if (rule.attributes.length > 0) {
		addTypeAttributes(rule.name, rule.attributes, index);
	}
}

function absorbAttribute(rule: AttributeDecl, file: string, index: SepolicyIndex): void {
	const existing = index.attributesByName.get(rule.name);
	if (existing) {
		index.diagnostics.push({
			severity: "warning",
			file,
			line: rule.line,
			message: `duplicate attribute '${rule.name}' (first declared at ${existing.file}:${existing.line})`,
		});
		return;
	}
	const indexed: IndexedAttributeDecl = { ...rule, file };
	index.attributesByName.set(rule.name, indexed);
}

function absorbTypeAttribute(rule: TypeAttributeAssoc, index: SepolicyIndex): void {
	addTypeAttributes(rule.type, rule.attributes, index);
}

function addTypeAttributes(type: string, attrs: string[], index: SepolicyIndex): void {
	let set = index.typeAttributeAssocs.get(type);
	if (!set) {
		set = new Set<string>();
		index.typeAttributeAssocs.set(type, set);
	}
	for (const a of attrs) set.add(a);
}

function absorbAllow(rule: AllowRule, file: string, index: SepolicyIndex): void {
	const tclassKey = joinTclass(rule.tclass);
	const indexed: IndexedAllowRule = { ...rule, file };
	pushUnique(index.allowsByContext, `${rule.scontext}::${rule.tcontext}::${tclassKey}`, indexed);
	pushUnique(index.allowsByTcontextClass, `${rule.tcontext}::${tclassKey}`, indexed);
}

function absorbNeverallow(rule: NeverallowRule, file: string, index: SepolicyIndex): void {
	const tclassKey = joinTclass(rule.tclass);
	const key = `${rule.scontext}::${rule.tcontext}::${tclassKey}`;
	const indexed: IndexedNeverallowRule = { ...rule, file };
	pushUnique(index.neverallowsByContext, key, indexed);
}

function absorbDontaudit(rule: DontauditRule, file: string, index: SepolicyIndex): void {
	const tclassKey = joinTclass(rule.tclass);
	const key = `${rule.scontext}::${rule.tcontext}::${tclassKey}`;
	const indexed: IndexedDontauditRule = { ...rule, file };
	pushUnique(index.dontauditsByContext, key, indexed);
}

function joinTclass(tclass: TeClass): string {
	return Array.isArray(tclass) ? tclass.join(",") : tclass;
}

// ---------------------------------------------------------------------------
// `*_contexts`
// ---------------------------------------------------------------------------

function ingestFileContexts(file: string, text: string, index: SepolicyIndex): void {
	const parsed = parseFileContexts(text);
	for (const e of parsed.entries) {
		index.fileContexts.push({ ...e, file });
		index.stats.fileContextsLines++;
	}
	for (const d of parsed.diagnostics) {
		propagateContextDiag(d, file, index);
		index.stats.fileContextsLines++;
	}
}

function ingestServiceContexts(file: string, text: string, index: SepolicyIndex): void {
	const parsed = parseServiceContexts(text);
	for (const e of parsed.entries) {
		const existing = index.serviceContexts.get(e.serviceName);
		if (existing) {
			index.diagnostics.push({
				severity: "warning",
				file,
				line: e.line,
				message: `duplicate service_contexts entry for '${e.serviceName}' (first declared at ${existing.file}:${existing.line})`,
			});
		}
		index.serviceContexts.set(e.serviceName, { ...e, file });
		index.stats.serviceContextsLines++;
	}
	for (const d of parsed.diagnostics) {
		propagateContextDiag(d, file, index);
		index.stats.serviceContextsLines++;
	}
}

function ingestPropertyContexts(file: string, text: string, index: SepolicyIndex): void {
	const parsed = parsePropertyContexts(text);
	for (const e of parsed.entries) {
		index.propertyContexts.push({ ...e, file });
		index.stats.propertyContextsLines++;
	}
	for (const d of parsed.diagnostics) {
		propagateContextDiag(d, file, index);
		index.stats.propertyContextsLines++;
	}
}

function ingestGenfsContexts(file: string, text: string, index: SepolicyIndex): void {
	const parsed = parseGenfsContexts(text);
	for (const e of parsed.entries) {
		index.genfsContexts.push({ ...e, file });
		index.stats.genfsContextsLines++;
	}
	for (const d of parsed.diagnostics) {
		propagateContextDiag(d, file, index);
		index.stats.genfsContextsLines++;
	}
}

// ---------------------------------------------------------------------------
// `te_macros`
// ---------------------------------------------------------------------------

function ingestMacros(file: string, text: string, index: SepolicyIndex): void {
	const parsed = findMacros(text);
	for (const m of parsed.macros) {
		const existing = index.macros.get(m.name);
		if (existing) {
			index.diagnostics.push({
				severity: "warning",
				file,
				line: m.line,
				message: `duplicate macro '${m.name}' (first declared at ${existing.file}:${existing.line})`,
			});
			continue;
		}
		index.macros.set(m.name, { ...m, file });
		index.stats.macroDefinitions++;
	}
	for (const d of parsed.diagnostics) propagateMacroDiag(d, file, index);
}

// ---------------------------------------------------------------------------
// Diagnostic propagators
// ---------------------------------------------------------------------------

function propagateTeDiag(d: TeParseDiagnostic, file: string, index: SepolicyIndex): void {
	index.diagnostics.push({
		severity: d.severity,
		file,
		line: d.line,
		message: d.message,
	});
}

function propagateContextDiag(d: ContextParseDiagnostic, file: string, index: SepolicyIndex): void {
	index.diagnostics.push({
		severity: d.severity,
		file,
		line: d.line,
		message: d.message,
	});
}

function propagateMacroDiag(d: MacroFinderDiagnostic, file: string, index: SepolicyIndex): void {
	index.diagnostics.push({
		severity: d.severity,
		file,
		line: d.line,
		message: d.message,
	});
}

function pushUnique<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}
