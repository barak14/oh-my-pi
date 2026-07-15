/**
 * gRPC resolver — pure helpers for matching LSP workspace-symbol hits back
 * to the stub classes we generated names for, and for looking up a proto
 * declaration in the index by FQN or short name.
 *
 * No I/O here. The tool handlers own the LSP session access and async
 * orchestration; this module stays pure so it's easy to unit-test.
 */

import type { SymbolInformation } from "../../types";
import type { ProtoDeclaration, ProtoEnumForward, ProtoFile, ProtoMessageForward, ProtoService } from "./parser";
import type { StubName } from "./stub-names";

export type ProtoDecl = ProtoService | ProtoMessageForward | ProtoEnumForward;

export interface ProtoLookup {
	file: ProtoFile;
	decl: ProtoDecl;
}

/**
 * Minimal proto index shape the resolver needs.
 */
export interface ProtoIndex {
	/** FQN → owning file. */
	byFqn: Map<string, ProtoFile>;
	/** Short name → list of files declaring that name (length>1 ⇒ ambiguous). */
	byShortName: Map<string, ProtoFile[]>;
}

/**
 * Find a service, message, or enum by FQN (preferred) or short name.
 * Short-name lookups that collide across packages return every candidate
 * via `{ ambiguous }` so callers can disambiguate.
 */
export function lookupByName(index: ProtoIndex, name: string): ProtoLookup | { ambiguous: ProtoLookup[] } | null {
	const file = index.byFqn.get(name);
	if (file) {
		const decl = findDecl(file, d => d.fqn === name);
		if (decl) return { file, decl };
	}

	const shortHits = index.byShortName.get(name);
	if (!shortHits || shortHits.length === 0) return null;

	if (shortHits.length > 1) {
		const matches: ProtoLookup[] = [];
		for (const f of shortHits) {
			for (const d of f.declarations) {
				if (d.name === name) matches.push({ file: f, decl: d });
			}
		}
		return { ambiguous: matches };
	}

	const f = shortHits[0]!;
	const decl = findDecl(f, d => d.name === name);
	return decl ? { file: f, decl } : null;
}

function findDecl(file: ProtoFile, pred: (d: ProtoDeclaration) => boolean): ProtoDecl | undefined {
	return file.declarations.find(pred) as ProtoDecl | undefined;
}

/**
 * Decide whether a workspace-symbol search hit is the stub class we were
 * looking for. Workspace-symbol shape varies across language servers:
 *   - jdtls / kotlin-lsp: nested class shows as `name="XxxImplBase"`,
 *     `containerName="XxxGrpc"` (with or without package prefix).
 *   - clangd: typically returns fully-qualified `pkg::Xxx::Service` in `name`.
 *   - tsserver: bare class name in `name`, file path in `containerName`.
 */
export function matchStubHit(hit: SymbolInformation, stub: StubName): boolean {
	const candidates = reconstructedFqns(hit, stub.language);
	return candidates.some(c => c === stub.fqn);
}

function reconstructedFqns(hit: SymbolInformation, lang: StubName["language"]): string[] {
	const name = hit.name;
	const container = hit.containerName;
	const out = new Set<string>();

	if (name) out.add(name);
	if (container && name) {
		out.add(`${container}.${name}`);
		out.add(`${container}::${name}`);
	}

	if ((lang === "java" || lang === "kotlin") && container && name) {
		out.add(`${container}.${name}`);
	}

	if (lang === "cpp" && container && name) {
		out.add(`${container}::${name}`);
	}

	return [...out];
}

/** Result of bucketing workspace-symbol hits against an expected stub set. */
export interface ClassifyStubHitsResult {
	/** Stub → hits matched to it. Stubs with zero matches are omitted. */
	matched: Map<StubName, SymbolInformation[]>;
	/** Hits that did not map to any stub. */
	unmatched: SymbolInformation[];
}

/**
 * Bucket a pool of workspace-symbol hits against the expected stub catalog
 * for a service. Each hit maps to at most one stub (first match wins).
 */
export function classifyStubHits(
	hits: ReadonlyArray<SymbolInformation>,
	stubs: ReadonlyArray<StubName>,
): ClassifyStubHitsResult {
	const matched = new Map<StubName, SymbolInformation[]>();
	const unmatched: SymbolInformation[] = [];
	for (const hit of hits) {
		let owner: StubName | null = null;
		for (const stub of stubs) {
			if (matchStubHit(hit, stub)) {
				owner = stub;
				break;
			}
		}
		if (owner) {
			const bucket = matched.get(owner);
			if (bucket) bucket.push(hit);
			else matched.set(owner, [hit]);
		} else {
			unmatched.push(hit);
		}
	}
	return { matched, unmatched };
}

/** Pick the last dot- or colon-separated segment — useful as an LSP query. */
export function lastSegment(fqn: string): string {
	const dot = fqn.lastIndexOf(".");
	const colon = fqn.lastIndexOf(":");
	const cut = Math.max(dot, colon);
	return cut >= 0 ? fqn.slice(cut + 1) : fqn;
}
