/**
 * Focal resolver — turns a user-supplied `focal` string into a single graphify node
 * (or an ambiguity / missing report) using three resolution shapes:
 *   1. graphify node id (`/^[a-z0-9_]+$/`) → direct lookup
 *   2. `<file>:<line>(:<col>)?` → floor-match by line within source_file
 *   3. symbol name → optional LSP `workspaceSymbol` pivot, then label fallback
 *
 * Pure module — accepts the LSP fan-out as an injected callback so tests need no LSP.
 */

import type { GraphIndex, GraphNode } from "./reader";
import { parseSourceLocation } from "./reader";

/** Result shape from `resolveFocal`. */
export type FocalResolution =
	| { kind: "resolved"; node: GraphNode }
	| { kind: "ambiguous"; candidates: GraphNode[] }
	| { kind: "missing"; reason: string };

/** Minimal hit shape from a workspace-symbol query. */
export interface WorkspaceSymbolHit {
	name: string;
	file: string;
	line: number;
	character?: number;
}

export type WorkspaceSymbolFn = (query: string) => Promise<WorkspaceSymbolHit[]>;

const NODE_ID_RE = /^[a-z0-9_]+$/;
const FILE_LINE_RE = /^(.+?):(\d+)(?::(\d+))?$/;

/** Floor-match: largest source_location ≤ target line, returning every node tied at that line. */
function floorMatchByLine(index: GraphIndex, file: string, line: number): GraphNode[] {
	const arr = index.nodesByFile.get(file);
	if (!arr || arr.length === 0) return [];
	let bestLine = -1;
	for (const n of arr) {
		const l = parseSourceLocation(n.source_location);
		if (l <= line && l > bestLine) bestLine = l;
	}
	if (bestLine < 0) return [];
	return arr.filter(n => parseSourceLocation(n.source_location) === bestLine);
}

/**
 * Resolve a focal string against the loaded graph index.
 *
 * Resolution order:
 *   1. graphify node id (matches `/^[a-z0-9_]+$/` AND present in `nodesById`)
 *   2. `<file>:<line>(:<col>)?` — column ignored; floor-match by line
 *   3. symbol name — if `lspWorkspaceSymbol` is provided, use its top hit;
 *      otherwise (and as a final fallback) match nodes by exact `label`
 */
export async function resolveFocal(
	index: GraphIndex,
	focal: string,
	lspWorkspaceSymbol?: WorkspaceSymbolFn,
): Promise<FocalResolution> {
	// Shape 1 — graphify node id.
	if (NODE_ID_RE.test(focal)) {
		const direct = index.nodesById.get(focal);
		if (direct) return { kind: "resolved", node: direct };
	}

	// Shape 2 — file:line[:col].
	const fl = FILE_LINE_RE.exec(focal);
	if (fl) {
		const file = fl[1] ?? "";
		const line = Number(fl[2]);
		const matches = floorMatchByLine(index, file, line);
		if (matches.length === 1) return { kind: "resolved", node: matches[0]! };
		if (matches.length > 1) return { kind: "ambiguous", candidates: matches };
		return { kind: "missing", reason: `no graphify node found at or before ${file}:${line}` };
	}

	// Shape 3 — symbol name via LSP workspaceSymbol, then label fallback.
	if (lspWorkspaceSymbol) {
		const hits = await lspWorkspaceSymbol(focal);
		if (hits.length > 0) {
			const top = hits[0]!;
			const matches = floorMatchByLine(index, top.file, top.line);
			if (matches.length === 1) return { kind: "resolved", node: matches[0]! };
			if (matches.length > 1) return { kind: "ambiguous", candidates: matches };
		}
	}

	const labelMatches: GraphNode[] = [];
	for (const n of index.nodesById.values()) {
		if (n.label === focal) labelMatches.push(n);
	}
	if (labelMatches.length === 1) return { kind: "resolved", node: labelMatches[0]! };
	if (labelMatches.length > 1) return { kind: "ambiguous", candidates: labelMatches };

	return { kind: "missing", reason: `focal '${focal}' not found in graph` };
}
