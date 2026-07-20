/**
 * Depth-bounded BFS over a loaded graphify graph index. Pure function, no I/O.
 *
 * Behaviour:
 *   - `kinds` aliases expand to call/contain/import/type/use/semantic/rationale/*.
 *   - Unknown kinds pass through as raw relation names.
 *   - `depth` defaults to 2 at the call site; capped at 5 here. `depth: 0` returns just focal.
 *   - Hyperedges containing a visited node are surfaced separately, not flattened to pairwise edges.
 *   - Edges whose relation isn't requested are skipped silently and don't count toward exhaustion.
 *   - Self-loops are included once via per-edge dedupe.
 *   - `exhausted` is true iff at least one allowed-relation neighbour of a depth-`depth` node was
 *     left unvisited because the depth cap stopped expansion.
 */

import type { GraphEdge, GraphHyperedge, GraphIndex, GraphNode } from "./reader";

/** Hard cap on traversal depth. */
export const MAX_DEPTH = 5;

/** Concrete relations behind the `rationale` kind alias — shared with graph hints. */
export const RATIONALE_RELATIONS: readonly string[] = ["rationale_for", "cites"];

const KIND_ALIASES: Readonly<Record<string, readonly string[]>> = {
	call: ["calls"],
	calls: ["calls"],
	contain: ["contains", "method"],
	contains: ["contains", "method"],
	import: ["imports_from"],
	imports: ["imports_from"],
	type: ["inherits", "implements"],
	types: ["inherits", "implements"],
	use: ["uses", "references"],
	uses: ["uses", "references"],
	semantic: ["semantically_similar_to", "conceptually_related_to", "shares_data_with"],
	rationale: RATIONALE_RELATIONS,
};

export interface BfsOptions {
	depth: number;
	kinds: string[];
}

export interface Subgraph {
	nodes: GraphNode[];
	edges: GraphEdge[];
	hyperedges: GraphHyperedge[];
	/** node id → minimum hop count from focal (focal itself = 0). */
	hops: Map<string, number>;
	exhausted: boolean;
}

/** Expand `kinds` aliases (and `*`) into the concrete relation set used by BFS filtering. */
export function expandKinds(index: GraphIndex, kinds: readonly string[]): Set<string> {
	const out = new Set<string>();
	for (const k of kinds) {
		if (k === "*") {
			for (const r of index.relations) out.add(r);
			continue;
		}
		const expanded = KIND_ALIASES[k];
		if (expanded) {
			for (const r of expanded) out.add(r);
		} else {
			// Unknown kinds pass through as raw relation names.
			out.add(k);
		}
	}
	return out;
}

/**
 * Depth-bounded BFS from `focalId`. Returns a `Subgraph` with the visited
 * nodes, edges, and any hyperedges containing a visited node.
 */
export function bfsSubgraph(index: GraphIndex, focalId: string, opts: BfsOptions): Subgraph {
	const focal = index.nodesById.get(focalId);
	if (!focal) {
		return { nodes: [], edges: [], hyperedges: [], hops: new Map(), exhausted: false };
	}
	const depth = Math.min(Math.max(0, opts.depth), MAX_DEPTH);
	const allowed = expandKinds(index, opts.kinds);

	const visitedNodes = new Map<string, GraphNode>();
	visitedNodes.set(focalId, focal);
	const hops = new Map<string, number>();
	hops.set(focalId, 0);
	const visitedEdges = new Set<GraphEdge>();
	const visitedHyper = new Set<GraphHyperedge>();

	// Empty `kinds` or zero depth: return focal only, nothing traversed.
	if (depth === 0 || opts.kinds.length === 0) {
		return {
			nodes: [focal],
			edges: [],
			hyperedges: [],
			hops,
			exhausted: false,
		};
	}

	let frontier: string[] = [focalId];
	for (let d = 0; d < depth; d++) {
		const next: string[] = [];
		for (const id of frontier) {
			const out = index.edgesBySource.get(id) ?? [];
			const inE = index.edgesByTarget.get(id) ?? [];
			for (const e of out) {
				if (!allowed.has(e.relation)) continue;
				if (visitedEdges.has(e)) continue;
				visitedEdges.add(e);
				const other = e.target;
				if (!visitedNodes.has(other)) {
					const n = index.nodesById.get(other);
					if (n) {
						visitedNodes.set(other, n);
						hops.set(other, d + 1);
						next.push(other);
					}
				}
			}
			for (const e of inE) {
				if (!allowed.has(e.relation)) continue;
				if (visitedEdges.has(e)) continue;
				visitedEdges.add(e);
				const other = e.source;
				if (!visitedNodes.has(other)) {
					const n = index.nodesById.get(other);
					if (n) {
						visitedNodes.set(other, n);
						hops.set(other, d + 1);
						next.push(other);
					}
				}
			}
			const hs = index.hyperedgesByNode.get(id) ?? [];
			for (const h of hs) {
				if (!allowed.has(h.relation)) continue;
				if (visitedHyper.has(h)) continue;
				visitedHyper.add(h);
				for (const nid of h.nodes) {
					if (visitedNodes.has(nid)) continue;
					const n = index.nodesById.get(nid);
					if (!n) continue;
					visitedNodes.set(nid, n);
					hops.set(nid, d + 1);
					next.push(nid);
				}
			}
		}
		frontier = next;
		if (frontier.length === 0) break;
	}

	// Exhaustion check: did the cap stop us from reaching at least one
	// allowed-relation neighbour of a depth-`depth` node?
	let exhausted = false;
	for (const id of frontier) {
		const out = index.edgesBySource.get(id) ?? [];
		const inE = index.edgesByTarget.get(id) ?? [];
		for (const e of out) {
			if (!allowed.has(e.relation)) continue;
			if (!visitedNodes.has(e.target)) {
				exhausted = true;
				break;
			}
		}
		if (exhausted) break;
		for (const e of inE) {
			if (!allowed.has(e.relation)) continue;
			if (!visitedNodes.has(e.source)) {
				exhausted = true;
				break;
			}
		}
		if (exhausted) break;
		const hs = index.hyperedgesByNode.get(id) ?? [];
		for (const h of hs) {
			if (!allowed.has(h.relation)) continue;
			if (!visitedHyper.has(h)) {
				exhausted = true;
				break;
			}
		}
		if (exhausted) break;
	}

	return {
		nodes: [...visitedNodes.values()],
		edges: [...visitedEdges],
		hyperedges: [...visitedHyper],
		hops,
		exhausted,
	};
}
