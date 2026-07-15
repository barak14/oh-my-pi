/**
 * SELinux denial analyzer — joins a parsed `Denial` against a
 * `SepolicyIndex` and emits a structured multi-facet diagnosis.
 *
 * Pure function: `(Denial, SepolicyIndex) → DenialAnalysis`. No I/O,
 * no walking, no policy compile. Six facets:
 *
 *   1. Direct allow      — always present (audit2allow-equivalent).
 *   2. Likely macro      — denial shape covers a `te_macros` definition's
 *                          surface `(tclass, perms)`.
 *   3. Possible mislabel — denial path's `file_contexts` row disagrees
 *                          with the runtime tcontext.
 *   4. Treble risk       — type-name prefix heuristic for system × vendor
 *                          partition crossings.
 *   5. Similar rules     — top-N existing allows by `tcontext::tclass`.
 *   6. Neverallow        — literal-match neverallows whose perm set
 *                          intersects the denial's perms.
 *
 * Out of scope:
 *   - M4 macro expansion (bodies are surface-pattern only).
 *   - Attribute-routed neverallow expansion.
 *   - Compiling the suggested allow against the actual policy.
 *   - Cross-domain transition graph reasoning.
 */

import type {
	Denial,
	DenialAnalysis,
	DirectAllowFacet,
	IndexedNeverallowRule,
	LikelyMacroFacet,
	NeverallowConflictFacet,
	PossibleMislabelFacet,
	SepolicyIndex,
	SimilarRulesFacet,
	TePermissionSet,
	TrebleRiskFacet,
} from "./types";

/** Maximum number of similar-rule citations to emit. */
export const SIMILAR_RULES_LIMIT = 5;

/** Type-name prefixes that strongly suggest the system partition. */
export const SYSTEM_PREFIXES: readonly string[] = ["system_", "init_", "core_", "platform_"];

/** Type-name prefixes that strongly suggest the vendor partition. */
export const VENDOR_PREFIXES: readonly string[] = ["vendor_", "hal_", "oem_", "odm_"];

// ---------------------------------------------------------------------------
// Top-level entry point
// ---------------------------------------------------------------------------

export function analyzeDenial(denial: Denial, index: SepolicyIndex): DenialAnalysis {
	const scontextDomain = parseContextType(denial.scontext);
	const tcontextType = parseContextType(denial.tcontext);
	const tclassJoined = denial.tclass;

	const directAllow = buildDirectAllow(denial, scontextDomain, tcontextType, tclassJoined);
	const similarRules = buildSimilarRules(index, tcontextType, tclassJoined);
	const likelyMacro = buildLikelyMacro(denial, index, scontextDomain, tcontextType);
	const possibleMislabel = buildPossibleMislabel(denial, index, tcontextType);
	const trebleRisk = buildTrebleRisk(scontextDomain, tcontextType);
	const neverallowConflict = buildNeverallowConflict(denial, index, scontextDomain, tcontextType, tclassJoined);

	const result: DenialAnalysis = { denial, directAllow, similarRules };
	if (likelyMacro !== undefined) result.likelyMacro = likelyMacro;
	if (possibleMislabel !== undefined) result.possibleMislabel = possibleMislabel;
	if (trebleRisk !== undefined) result.trebleRisk = trebleRisk;
	if (neverallowConflict !== undefined) result.neverallowConflict = neverallowConflict;
	return result;
}

// ---------------------------------------------------------------------------
// parseContextType — split `user:role:type:level[:cats]`
// ---------------------------------------------------------------------------

export function parseContextType(raw: string): string | null {
	const first = raw.indexOf(":");
	if (first <= 0) return null;
	const second = raw.indexOf(":", first + 1);
	if (second <= first + 1) return null;
	const third = raw.indexOf(":", second + 1);
	if (third <= second + 1) return null;
	const level = raw.slice(third + 1);
	if (level.length === 0) return null;
	const type = raw.slice(second + 1, third);
	return type.length > 0 ? type : null;
}

// ---------------------------------------------------------------------------
// Facet 1: direct allow
// ---------------------------------------------------------------------------

function buildDirectAllow(
	denial: Denial,
	scontextDomain: string | null,
	tcontextType: string | null,
	tclassJoined: string,
): DirectAllowFacet {
	const sDomain = scontextDomain ?? denial.scontext;
	const tType = tcontextType ?? denial.tcontext;
	const permsBlock = formatPermissions(denial.permissions);
	const rule = `allow ${sDomain} ${tType}:${tclassJoined} ${permsBlock};`;
	return {
		source: "audit2allow",
		confidence: "high",
		partial: false,
		rule,
		scontext: sDomain,
		tcontext: tType,
		tclass: tclassJoined,
		permissions: denial.permissions,
	};
}

function formatPermissions(perms: string[]): string {
	if (perms.length === 1) return perms[0]!;
	return `{ ${perms.join(" ")} }`;
}

// ---------------------------------------------------------------------------
// Facet 2: likely macro
// ---------------------------------------------------------------------------

function buildLikelyMacro(
	denial: Denial,
	index: SepolicyIndex,
	scontextDomain: string | null,
	tcontextType: string | null,
): LikelyMacroFacet | undefined {
	const denialPerms = new Set(denial.permissions);
	if (denialPerms.size === 0) return undefined;

	interface Candidate {
		name: string;
		line: number;
		file: string;
		excessPerms: number;
		macroPerms: string[];
	}
	const candidates: Candidate[] = [];

	for (const [name, macro] of index.macros) {
		for (const shape of macro.permissionShape) {
			if (shape.tclass !== denial.tclass) continue;
			const macroPermSet = new Set(shape.permissions);
			let isSuperset = true;
			for (const p of denialPerms) {
				if (!macroPermSet.has(p)) {
					isSuperset = false;
					break;
				}
			}
			if (!isSuperset) continue;
			candidates.push({
				name,
				line: macro.line,
				file: macro.file,
				excessPerms: macroPermSet.size - denialPerms.size,
				macroPerms: shape.permissions,
			});
		}
	}

	if (candidates.length === 0) return undefined;

	candidates.sort((a, b) => {
		if (a.excessPerms !== b.excessPerms) return a.excessPerms - b.excessPerms;
		if (a.name.length !== b.name.length) return a.name.length - b.name.length;
		return a.name.localeCompare(b.name);
	});
	const best = candidates[0]!;

	return {
		source: "macro-match",
		confidence: "medium",
		partial: false,
		macroName: best.name,
		macroLine: best.line,
		macroFile: best.file,
		suggestion: renderMacroSuggestion(best.name, scontextDomain, tcontextType),
		reason: `macro grants ${best.macroPerms.join(" ")} on ${denial.tclass}; denial needs ${denial.permissions.join(" ")}`,
	};
}

function renderMacroSuggestion(name: string, scontextDomain: string | null, tcontextType: string | null): string {
	const s = scontextDomain ?? "<scontext>";
	const t = tcontextType ?? "<tcontext>";
	return `${name}(${s}, ${t})`;
}

// ---------------------------------------------------------------------------
// Facet 3: possible mislabel
// ---------------------------------------------------------------------------

function buildPossibleMislabel(
	denial: Denial,
	index: SepolicyIndex,
	tcontextType: string | null,
): PossibleMislabelFacet | undefined {
	if (denial.path === undefined || denial.path.length === 0) return undefined;
	if (tcontextType === null) return undefined;

	let last: { line: number; pathRegex: string; file: string; type: string } | null = null;
	for (const entry of index.fileContexts) {
		let re: RegExp;
		try {
			re = new RegExp(`^${entry.pathRegex}$`);
		} catch {
			continue;
		}
		if (re.test(denial.path)) {
			last = {
				line: entry.line,
				pathRegex: entry.pathRegex,
				file: entry.file,
				type: entry.context.type,
			};
		}
	}

	if (last === null) {
		return {
			source: "context-mismatch",
			confidence: "low",
			partial: false,
			path: denial.path,
			denialTcontextType: tcontextType,
			expectedType: "(no file_contexts entry)",
			note: `path '${denial.path}' has no entry in file_contexts; consider labeling it explicitly rather than adding an allow rule for '${tcontextType}'`,
		};
	}

	if (last.type === tcontextType) return undefined;

	return {
		source: "context-mismatch",
		confidence: "high",
		partial: false,
		path: denial.path,
		denialTcontextType: tcontextType,
		expectedType: last.type,
		fileContextEntry: { line: last.line, pathRegex: last.pathRegex, file: last.file },
		note: `path '${denial.path}' is labeled '${tcontextType}' at runtime but file_contexts (${last.file}:${last.line}) maps it to '${last.type}'; relabel the file (likely with restorecon) instead of adding an allow rule`,
	};
}

// ---------------------------------------------------------------------------
// Facet 4: Treble / partition-boundary risk
// ---------------------------------------------------------------------------

function classifyPartition(typeName: string | null): "system" | "vendor" | "unknown" {
	if (typeName === null) return "unknown";
	for (const p of SYSTEM_PREFIXES) {
		if (typeName.startsWith(p)) return "system";
	}
	for (const p of VENDOR_PREFIXES) {
		if (typeName.startsWith(p)) return "vendor";
	}
	return "unknown";
}

function buildTrebleRisk(scontextDomain: string | null, tcontextType: string | null): TrebleRiskFacet | undefined {
	const sPart = classifyPartition(scontextDomain);
	const tPart = classifyPartition(tcontextType);
	if (sPart === "unknown" && tPart === "unknown") return undefined;
	if (sPart === tPart) return undefined;
	if (sPart === "unknown" || tPart === "unknown") return undefined;
	return {
		source: "heuristic",
		confidence: "low",
		partial: false,
		scontextPartition: sPart,
		tcontextPartition: tPart,
		reason: `scontext domain '${scontextDomain}' looks like a ${sPart} type while tcontext type '${tcontextType}' looks like a ${tPart} type — Treble forbids most ${sPart}↔${tPart} access; review whether this should go through a HAL interface or be denied`,
	};
}

// ---------------------------------------------------------------------------
// Facet 5: similar existing rules
// ---------------------------------------------------------------------------

function buildSimilarRules(index: SepolicyIndex, tcontextType: string | null, tclassJoined: string): SimilarRulesFacet {
	if (tcontextType === null) {
		return { source: "sepolicy-index", confidence: "high", partial: false, hits: [] };
	}
	const key = `${tcontextType}::${tclassJoined}`;
	const matches = index.allowsByTcontextClass.get(key);
	if (matches === undefined || matches.length === 0) {
		return { source: "sepolicy-index", confidence: "high", partial: false, hits: [] };
	}
	const top = matches.slice(0, SIMILAR_RULES_LIMIT);
	return {
		source: "sepolicy-index",
		confidence: "high",
		partial: false,
		hits: top.map(rule => ({ rule })),
	};
}

// ---------------------------------------------------------------------------
// Facet 6: neverallow conflict
// ---------------------------------------------------------------------------

function buildNeverallowConflict(
	denial: Denial,
	index: SepolicyIndex,
	scontextDomain: string | null,
	tcontextType: string | null,
	tclassJoined: string,
): NeverallowConflictFacet | undefined {
	if (scontextDomain === null || tcontextType === null) return undefined;

	const key = `${scontextDomain}::${tcontextType}::${tclassJoined}`;
	const matches = index.neverallowsByContext.get(key);
	if (matches === undefined || matches.length === 0) return undefined;

	const denialPermSet = new Set(denial.permissions);
	const conflicts: IndexedNeverallowRule[] = [];
	for (const rule of matches) {
		if (permissionSetIntersects(rule.permissions, denialPermSet)) {
			conflicts.push(rule);
		}
	}
	if (conflicts.length === 0) return undefined;

	return {
		source: "sepolicy-index",
		confidence: "medium",
		// Attribute-routed neverallows are not expanded.
		partial: true,
		conflicts,
		note: "literal scontext match only — attribute-routed neverallows (e.g. `neverallow domain ...`) are not expanded in v1 and may still apply at policy-compile time",
	};
}

/**
 * `*` matches every perm; `list { a b }` matches when any of `a`/`b` is in
 * the denial's perms; `complement { a }` matches when the denial has any
 * perm *not* in the complement set.
 */
export function permissionSetIntersects(rulePerms: TePermissionSet, denialPerms: Set<string>): boolean {
	if (denialPerms.size === 0) return false;
	if (rulePerms.kind === "all") return true;
	if (rulePerms.kind === "list") {
		for (const p of rulePerms.permissions) {
			if (denialPerms.has(p)) return true;
		}
		return false;
	}
	const complementSet = new Set(rulePerms.permissions);
	for (const p of denialPerms) {
		if (!complementSet.has(p)) return true;
	}
	return false;
}
