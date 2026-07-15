/**
 * Structured-output renderer for `lsp graph` results. Pure formatting — no I/O.
 *
 * Produces this JSON shape:
 *   {
 *     focal, depth, nodes, edges, hyperedges,
 *     provenance, exhaustiveness, graph_age, next_step
 *   }
 *
 * For the missing-graph fall-through (no `graphify-out/graph.json` present)
 * use `renderFallThrough(reason)` which returns the install-recipe block.
 */

import type { GraphEdge, GraphHyperedge, GraphNode } from "./reader";
import { parseSourceLocation } from "./reader";
import type { Staleness } from "./staleness";
import type { WatcherStatus } from "./watcher";

export interface RenderedFocal {
	id: string;
	label: string;
	file: string;
	line: number;
	community?: number;
}

export interface RenderedNode extends RenderedFocal {
	hops: number;
}

export interface RenderedEdge {
	from: string;
	to: string;
	relation: string;
	confidence: string;
	confidence_score: number;
	source_file: string;
	source_location: string;
}

export interface RenderedHyperedge {
	id: string;
	label: string;
	nodes: string[];
	relation: string;
	confidence: string;
	confidence_score: number;
	source_file: string;
}

export interface Provenance {
	source: "graphify";
	confidence: "high";
	partial: boolean;
	scope: "workspace";
	watcher?: WatcherStatus;
}

export type Exhaustiveness = { kind: "exhaustive" } | { kind: "filtered"; shown: number; hint: string };

export interface GraphAge {
	manifest_mtime_iso: string;
	minutes_old: number;
}

export interface GraphResult {
	focal: RenderedFocal;
	depth: number;
	nodes: RenderedNode[];
	edges: RenderedEdge[];
	hyperedges: RenderedHyperedge[];
	provenance: Provenance;
	exhaustiveness: Exhaustiveness;
	graph_age: GraphAge | null;
	next_step: string;
	staleness?: Staleness;
}

export interface FallThroughResult {
	fall_through: {
		reason: string;
		recipe: string[];
		alternative: string;
	};
	watcher?: WatcherStatus;
}

/** Inputs to `renderGraphResult`. Caller supplies the BFS output plus metadata. */
export interface RenderInput {
	focal: GraphNode;
	depth: number;
	nodes: GraphNode[];
	edges: GraphEdge[];
	hyperedges: GraphHyperedge[];
	hops: Map<string, number>;
	exhausted: boolean;
	/** ms epoch from `graphify-out/manifest.json`, or null if manifest absent. */
	manifestMtime: number | null;
	/** Wall-clock for staleness math. Defaults to `Date.now()`; injectable for tests. */
	now?: number;
	/** Optional graphify watcher status, surfaced in `provenance.watcher`. */
	watcher?: WatcherStatus;
	/** Optional staleness signal, surfaced as `result.staleness`. */
	staleness?: Staleness;
}

function toRenderedNode(n: GraphNode, hops: number): RenderedNode {
	return {
		id: n.id,
		label: n.label,
		file: n.source_file,
		line: parseSourceLocation(n.source_location),
		community: n.community,
		hops,
	};
}

/** Render a successful graph query into the structured-output shape. */
export function renderGraphResult(input: RenderInput): GraphResult {
	const focal: RenderedFocal = {
		id: input.focal.id,
		label: input.focal.label,
		file: input.focal.source_file,
		line: parseSourceLocation(input.focal.source_location),
		community: input.focal.community,
	};

	const nodes: RenderedNode[] = input.nodes.map(n => toRenderedNode(n, input.hops.get(n.id) ?? 0));
	const edges: RenderedEdge[] = input.edges.map(e => ({
		from: e.source,
		to: e.target,
		relation: e.relation,
		confidence: e.confidence,
		confidence_score: e.confidence_score,
		source_file: e.source_file,
		source_location: e.source_location,
	}));
	const hyperedges: RenderedHyperedge[] = input.hyperedges.map(h => ({
		id: h.id,
		label: h.label,
		nodes: h.nodes,
		relation: h.relation,
		confidence: h.confidence,
		confidence_score: h.confidence_score,
		source_file: h.source_file,
	}));

	let graph_age: GraphAge | null = null;
	if (input.manifestMtime !== null) {
		const now = input.now ?? Date.now();
		const ageMs = Math.max(0, now - input.manifestMtime);
		graph_age = {
			manifest_mtime_iso: new Date(input.manifestMtime).toISOString(),
			minutes_old: Math.round(ageMs / 60_000),
		};
	}

	const exhaustiveness: Exhaustiveness = input.exhausted
		? { kind: "filtered", shown: nodes.length, hint: "increase depth or filter kinds" }
		: { kind: "exhaustive" };

	return {
		focal,
		depth: input.depth,
		nodes,
		edges,
		hyperedges,
		provenance: {
			source: "graphify",
			confidence: "high",
			partial: false,
			scope: "workspace",
			...(input.watcher ? { watcher: input.watcher } : {}),
		},
		exhaustiveness,
		graph_age,
		next_step: `lsp inspect ${input.focal.label}`,
		...(input.staleness ? { staleness: input.staleness } : {}),
	};
}

/** Render the fall-through block emitted when `graphify-out/graph.json` is absent. */
export function renderFallThrough(reason: string, watcher?: WatcherStatus): FallThroughResult {
	return {
		fall_through: {
			reason,
			recipe: ["pip install graphifyy", "graphify hook install", "graphify ."],
			alternative: "lsp references / lsp definition / lsp implementation",
		},
		...(watcher ? { watcher } : {}),
	};
}
