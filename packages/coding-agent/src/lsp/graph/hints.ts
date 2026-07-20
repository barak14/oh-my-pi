/**
 * Gated next_step hints pointing INTO `lsp graph` from precise LSP actions
 * (references / call_hierarchy / inspect).
 *
 * A hint is emitted only when every gate passes:
 *   1. `graphify-out/graph.json` exists (loadGraph — mtime-cached),
 *   2. the graph is fresh (checkStaleness === "fresh", 30s TTL cache),
 *   3. `symbol` matches a graph node label exactly.
 *
 * Callers add their own breadth condition (wide references, truncated
 * hierarchy walk, rationale edges present) before emitting — a hint that
 * fires on narrow results trains the model to ignore next_step entirely.
 */

import * as path from "node:path";
import { RATIONALE_RELATIONS } from "./bfs";
import type { GraphIndex, GraphNode } from "./reader";
import { loadGraph } from "./reader";
import { checkStaleness } from "./staleness";

/** Resolved hint target: the exact-label node plus edge facts callers gate on. */
export interface GraphHintTarget {
	node: GraphNode;
	/** True when a `rationale_for` / `cites` edge touches the node. */
	hasRationaleEdges: boolean;
}

const FRESHNESS_TTL_MS = 30_000;
const freshnessCache = new Map<string, { at: number; fresh: boolean }>();

/** Per-index label → first node lookup, built lazily and dropped with the index. */
const labelIndexes = new WeakMap<GraphIndex, Map<string, GraphNode>>();

/** Test-only: drop the freshness TTL cache. */
export function clearGraphHintCache(): void {
	freshnessCache.clear();
}

async function isFresh(root: string): Promise<boolean> {
	const cached = freshnessCache.get(root);
	const now = Date.now();
	if (cached && now - cached.at < FRESHNESS_TTL_MS) return cached.fresh;
	const staleness = await checkStaleness(root);
	const fresh = staleness.kind === "fresh";
	freshnessCache.set(root, { at: now, fresh });
	return fresh;
}

function labelIndexFor(index: GraphIndex): Map<string, GraphNode> {
	let byLabel = labelIndexes.get(index);
	if (!byLabel) {
		byLabel = new Map();
		for (const node of index.nodesById.values()) {
			if (!byLabel.has(node.label)) byLabel.set(node.label, node);
		}
		labelIndexes.set(index, byLabel);
	}
	return byLabel;
}

/**
 * Resolve `symbol` to a graph-hint target, or null when any gate fails.
 * Never throws — a broken graph.json means no hint, not an error; the
 * `lsp graph` action itself surfaces parse failures.
 */
export async function findGraphHintTarget(cwd: string, symbol: string): Promise<GraphHintTarget | null> {
	if (!symbol) return null;
	let index: GraphIndex | null;
	try {
		index = await loadGraph(cwd);
	} catch {
		return null;
	}
	if (!index) return null;
	if (!(await isFresh(path.resolve(cwd)))) return null;

	const node = labelIndexFor(index).get(symbol);
	if (!node) return null;

	const touching = [...(index.edgesBySource.get(node.id) ?? []), ...(index.edgesByTarget.get(node.id) ?? [])];
	const hasRationaleEdges = touching.some(e => RATIONALE_RELATIONS.includes(e.relation));
	return { node, hasRationaleEdges };
}

/** Copy-pasteable `lsp graph(...)` invocation for a next_step field or trailer. */
export function formatGraphHint(symbol: string, kinds?: "call" | "rationale"): string {
	const focal = symbol.replaceAll("'", "\\'");
	return kinds ? `lsp graph(focal: '${focal}', kinds: ['${kinds}'])` : `lsp graph(focal: '${focal}')`;
}
