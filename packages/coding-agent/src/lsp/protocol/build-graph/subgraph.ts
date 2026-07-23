import path from "node:path";
import type {
	BuildDepsEdge,
	BuildGraphEdge,
	BuildGraphMavenInfo,
	BuildGraphNode,
	MultiKindSubgraph,
} from "../../render";
import { resolveGradleSource } from "../gradle/resolver";
import type { GradleSourceResolution } from "../gradle/types";
import { getOrBuildMavenBridge } from "../maven/index-cache";
import { coordOf, declaredCoordsOf } from "../maven/lookups";
import type { BuildGraph } from "./types";

/**
 * BFS over `graph.reverseDeps` from `name`, tracking depth + which `<prefix>_libs`
 * field on each consumer carries the dep. Mirrors {@link findReverseDeps} but
 * augments each visited consumer with the edge-kind + via-name needed by the
 * `build_deps` action's tree render.
 */
export function collectReverseDepEdges(graph: BuildGraph, name: string, maxDepth: number): BuildDepsEdge[] {
	const edges: BuildDepsEdge[] = [];
	const seen = new Set<string>([name]);
	const queue: Array<{ name: string; depth: number }> = [{ name, depth: 0 }];
	while (queue.length > 0) {
		const head = queue.shift();
		if (!head) break;
		if (head.depth >= maxDepth) continue;
		const directRevs = graph.reverseDeps.get(head.name) ?? [];
		for (const consumer of directRevs) {
			if (seen.has(consumer.name)) continue;
			seen.add(consumer.name);
			const consumerEntry = graph.byName.get(consumer.name);
			let edgeKind = "lib";
			if (consumerEntry?.deps) {
				for (const [prefix, names] of consumerEntry.deps.libs) {
					if (names.includes(head.name)) {
						edgeKind = prefix;
						break;
					}
				}
			}
			edges.push({
				consumer,
				via: graph.byName.get(head.name)?.module ?? consumer,
				edgeKind,
				depth: head.depth + 1,
			});
			queue.push({ name: consumer.name, depth: head.depth + 1 });
		}
	}
	return edges;
}

/** Default kinds when caller omits `kinds` for `action=build_graph`. */
export const ALL_BUILD_GRAPH_KINDS: readonly string[] = [
	"static",
	"shared",
	"whole_static",
	"header",
	"gradle",
	"maven",
	"source",
] as const;

/** Lib-edge kinds traversed by the BFS (the cross-cut kinds — maven/source — never advance the BFS). */
export const FORWARD_EDGE_KINDS: Record<string, true> = {
	static: true,
	shared: true,
	whole_static: true,
	header: true,
	gradle: true,
};

export function normalizeBuildGraphKinds(input: unknown): readonly string[] {
	if (!Array.isArray(input) || input.length === 0) return ALL_BUILD_GRAPH_KINDS;
	const known = new Set(ALL_BUILD_GRAPH_KINDS);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const v of input) {
		if (typeof v !== "string") continue;
		const trimmed = v.trim();
		if (!trimmed || !known.has(trimmed) || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out.length > 0 ? out : ALL_BUILD_GRAPH_KINDS;
}

/**
 * Forward BFS over `graph.byName` for the libs prefixes in `kindFilter`.
 * Sibling to {@link collectReverseDepEdges}; emits the same per-edge kind
 * shape but oriented from-root outward.
 */
export function collectForwardDepEdges(
	graph: BuildGraph,
	startName: string,
	maxDepth: number,
	kindFilter: ReadonlySet<string>,
): { nodes: BuildGraphNode[]; edges: BuildGraphEdge[]; truncated: boolean } {
	const nodes: BuildGraphNode[] = [];
	const edges: BuildGraphEdge[] = [];
	const seen = new Set<string>();
	const startEntry = graph.byName.get(startName);
	if (!startEntry) return { nodes, edges, truncated: false };
	nodes.push({ name: startName, module: startEntry.module, depth: 0 });
	seen.add(startName);
	let truncated = false;
	const queue: Array<{ name: string; depth: number }> = [{ name: startName, depth: 0 }];
	while (queue.length > 0) {
		const head = queue.shift();
		if (!head) break;
		const entry = graph.byName.get(head.name);
		if (!entry?.deps) continue;
		for (const [prefix, deps] of entry.deps.libs) {
			if (!FORWARD_EDGE_KINDS[prefix]) continue;
			if (!kindFilter.has(prefix)) continue;
			for (const depName of deps) {
				if (head.depth >= maxDepth) {
					truncated = true;
					continue;
				}
				edges.push({ from: head.name, to: depName, kind: prefix, depth: head.depth + 1 });
				if (seen.has(depName)) continue;
				seen.add(depName);
				const depEntry = graph.byName.get(depName);
				nodes.push({ name: depName, module: depEntry?.module ?? null, depth: head.depth + 1 });
				queue.push({ name: depName, depth: head.depth + 1 });
			}
		}
	}
	return { nodes, edges, truncated };
}

/** Cap on how many `srcs` entries per node we resolve through Gradle. */
export const SOURCE_RESOLUTION_CAP_PER_NODE = 3;

export async function buildMultiKindSubgraph(
	cwd: string,
	graph: BuildGraph,
	startName: string,
	depth: number,
	kinds: readonly string[],
): Promise<MultiKindSubgraph> {
	const kindSet = new Set(kinds);
	const startEntry = graph.byName.get(startName);
	const root = startEntry?.module ?? null;
	const { nodes, edges, truncated } = collectForwardDepEdges(graph, startName, depth, kindSet);

	const maven: BuildGraphMavenInfo[] = [];
	if (kindSet.has("maven")) {
		const bridge = await getOrBuildMavenBridge(cwd);
		for (const node of nodes) {
			const produced = coordOf(bridge, node.name);
			const declared = declaredCoordsOf(bridge, node.name);
			if (produced || declared.length > 0) {
				maven.push({ name: node.name, produced, declared });
			}
		}
	}

	const sourceResolutions: GradleSourceResolution[] = [];
	if (kindSet.has("source")) {
		const seenSources = new Set<string>();
		for (const node of nodes) {
			const entry = graph.byName.get(node.name);
			if (!entry?.deps) continue;
			let count = 0;
			for (const src of entry.deps.srcs) {
				if (count >= SOURCE_RESOLUTION_CAP_PER_NODE) break;
				const moduleDir = path.dirname(entry.module.file);
				const rel = path.join(moduleDir, src);
				if (seenSources.has(rel)) continue;
				seenSources.add(rel);
				count += 1;
				const r = await resolveGradleSource(cwd, rel);
				if (r.module) sourceResolutions.push(r);
			}
		}
	}

	return {
		root,
		nodes,
		edges,
		truncated,
		maven,
		source: sourceResolutions,
		kinds,
	};
}
