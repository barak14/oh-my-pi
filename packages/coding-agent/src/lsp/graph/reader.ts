/**
 * Graphify-out reader — lazily loads `graphify-out/graph.json` (NetworkX
 * node-link format) from a project cwd, builds in-memory indices, and
 * caches per-cwd with mtime-invalidation against `graphify-out/manifest.json`.
 *
 * Schema (NetworkX node-link, top-level keys verified against this repo's
 * graphify-out/graph.json):
 *   {
 *     directed: boolean,
 *     multigraph: boolean,
 *     graph: unknown,
 *     nodes: GraphNode[],
 *     links: GraphEdge[],     // NOT "edges"
 *     hyperedges: GraphHyperedge[]
 *   }
 *
 * Pure I/O + indexing. No traversal logic — see `bfs.ts`.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";

/** EXTRACTED = AST-derived. INFERRED = LLM-extracted. AMBIGUOUS = LLM-flagged uncertain. */
export type GraphConfidence = "EXTRACTED" | "INFERRED" | "AMBIGUOUS" | string;

/** A node in the graphify graph. `source_location` is `"L<n>"` (1-indexed start line) or empty. */
export interface GraphNode {
	id: string;
	label: string;
	source_file: string;
	source_location: string;
	file_type: string;
	community?: number;
	norm_label?: string;
}

/** A directed edge between two graphify nodes. */
export interface GraphEdge {
	source: string;
	target: string;
	relation: string;
	confidence: GraphConfidence;
	confidence_score: number;
	source_file: string;
	source_location: string;
	weight: number;
}

/** An N-ary hyperedge connecting several nodes. */
export interface GraphHyperedge {
	id: string;
	label: string;
	nodes: string[];
	relation: string;
	confidence: GraphConfidence;
	confidence_score: number;
	source_file: string;
}

/** In-memory indices over a parsed graphify graph. */
export interface GraphIndex {
	cwd: string;
	nodesById: Map<string, GraphNode>;
	/** source_file → nodes sorted by line ascending (for floor-match queries). */
	nodesByFile: Map<string, GraphNode[]>;
	edgesBySource: Map<string, GraphEdge[]>;
	edgesByTarget: Map<string, GraphEdge[]>;
	edges: GraphEdge[];
	hyperedges: GraphHyperedge[];
	hyperedgesByNode: Map<string, GraphHyperedge[]>;
	relations: Set<string>;
	/** ms epoch from `graphify-out/manifest.json` mtime, or null if absent. */
	manifestMtime: number | null;
}

interface CacheEntry {
	index: GraphIndex;
	manifestMtime: number | null;
	graphMtime: number;
}

const cache = new Map<string, CacheEntry>();

/** Clear cached graph for one cwd, or every cached cwd when omitted. Test-only entry point. */
export function clearGraphCache(cwd?: string): void {
	if (cwd === undefined) {
		cache.clear();
		return;
	}
	cache.delete(path.resolve(cwd));
}

/** Parse the line component out of graphify's `"L<n>"` source_location. Returns 0 on miss. */
export function parseSourceLocation(loc: string | undefined): number {
	if (!loc) return 0;
	const m = /^L(\d+)/.exec(loc);
	return m ? Number(m[1]) : 0;
}

async function statMtime(filePath: string): Promise<number | null> {
	try {
		const s = await fs.stat(filePath);
		return s.mtimeMs;
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

/**
 * Load `graphify-out/graph.json` from the given cwd, build indices, and cache.
 * Returns null if the file is missing (graphify never run); throws on parse error.
 * Re-reads when either graph.json or manifest.json mtime has changed.
 */
export async function loadGraph(cwd: string): Promise<GraphIndex | null> {
	const root = path.resolve(cwd);
	const graphPath = path.join(root, "graphify-out", "graph.json");
	const manifestPath = path.join(root, "graphify-out", "manifest.json");

	const graphMtime = await statMtime(graphPath);
	if (graphMtime === null) return null;

	const manifestMtime = await statMtime(manifestPath);

	const cached = cache.get(root);
	if (cached && cached.graphMtime === graphMtime && cached.manifestMtime === manifestMtime) {
		return cached.index;
	}

	const text = await Bun.file(graphPath).text();
	const raw = JSON.parse(text) as {
		directed?: boolean;
		multigraph?: boolean;
		graph?: unknown;
		nodes?: GraphNode[];
		links?: GraphEdge[];
		hyperedges?: GraphHyperedge[];
	};

	const nodes = raw.nodes ?? [];
	const links = raw.links ?? [];
	const hyperedges = raw.hyperedges ?? [];

	const nodesById = new Map<string, GraphNode>();
	const nodesByFile = new Map<string, GraphNode[]>();
	for (const n of nodes) {
		nodesById.set(n.id, n);
		if (!n.source_file) continue;
		let arr = nodesByFile.get(n.source_file);
		if (!arr) {
			arr = [];
			nodesByFile.set(n.source_file, arr);
		}
		arr.push(n);
	}
	for (const arr of nodesByFile.values()) {
		arr.sort((a, b) => parseSourceLocation(a.source_location) - parseSourceLocation(b.source_location));
	}

	const edgesBySource = new Map<string, GraphEdge[]>();
	const edgesByTarget = new Map<string, GraphEdge[]>();
	const relations = new Set<string>();
	for (const e of links) {
		relations.add(e.relation);
		let s = edgesBySource.get(e.source);
		if (!s) {
			s = [];
			edgesBySource.set(e.source, s);
		}
		s.push(e);
		let t = edgesByTarget.get(e.target);
		if (!t) {
			t = [];
			edgesByTarget.set(e.target, t);
		}
		t.push(e);
	}

	const hyperedgesByNode = new Map<string, GraphHyperedge[]>();
	for (const h of hyperedges) {
		relations.add(h.relation);
		for (const id of h.nodes) {
			let arr = hyperedgesByNode.get(id);
			if (!arr) {
				arr = [];
				hyperedgesByNode.set(id, arr);
			}
			arr.push(h);
		}
	}

	const index: GraphIndex = {
		cwd: root,
		nodesById,
		nodesByFile,
		edgesBySource,
		edgesByTarget,
		edges: links,
		hyperedges,
		hyperedgesByNode,
		relations,
		manifestMtime,
	};

	cache.set(root, { index, manifestMtime, graphMtime });
	logger.debug("graph reader: loaded", {
		cwd: root,
		nodes: nodes.length,
		links: links.length,
		hyperedges: hyperedges.length,
	});
	return index;
}
