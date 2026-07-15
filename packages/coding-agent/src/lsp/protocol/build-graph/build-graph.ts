/**
 * Build-graph queries on top of the Android.bp / Android.mk module index.
 *
 * `gradle_android_app` and `gradle_android_library` are first-class graph
 * nodes: consumers of the graph see a populated `nodeKind` discriminator
 * on every `ModuleEntry` (carried through from the indexer). Combined with
 * the generic libs map, a `gradle_android_app` querying `findReverseDeps`
 * traverses `gradle_libs:` edges with no special-case code.
 *
 * Unsupported:
 *   - cc_defaults inheritance resolution
 *   - Android.mk dep extraction (graph treats them as sinks)
 *   - filegroup `:name` resolution (surfaced verbatim under their key)
 */

import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import type { ModuleEntry, ModuleIndex } from "../android-bp/types";
import { extractAllBpModuleBodies, extractBpModuleDeps } from "./bp-module-deps";
import type { BpModuleDeps, BuildGraph } from "./types";

/**
 * Build the graph from a `ModuleIndex`. Re-reads each `.bp` file
 * referenced by the index because the existing parser doesn't capture
 * body fields.
 */
export async function buildBuildGraph(workspaceRoot: string, index: ModuleIndex): Promise<BuildGraph> {
	const start = Date.now();
	const graph: BuildGraph = {
		byName: new Map(),
		bySource: new Map(),
		reverseDeps: new Map(),
		stats: { bpModulesIndexed: 0, mkModulesSkipped: 0, sourcesIndexed: 0, durationMs: 0 },
	};

	const byFile = new Map<string, ModuleEntry[]>();
	for (const entry of index.entries) {
		if (entry.source !== "bp") {
			graph.stats.mkModulesSkipped++;
			graph.byName.set(entry.name, { module: entry, deps: null });
			continue;
		}
		const list = byFile.get(entry.file);
		if (list) list.push(entry);
		else byFile.set(entry.file, [entry]);
	}

	await Promise.all(
		[...byFile.entries()].map(async ([file, entries]) => {
			const abs = path.isAbsolute(file) ? file : path.join(workspaceRoot, file);
			let text: string;
			try {
				text = await Bun.file(abs).text();
			} catch (err) {
				if (!isEnoent(err)) throw err;
				for (const entry of entries) graph.byName.set(entry.name, { module: entry, deps: null });
				return;
			}

			const bodies = extractAllBpModuleBodies(text);
			const parsedByName = new Map<string, BpModuleDeps>();
			for (const raw of bodies) {
				if (!raw.name) continue;
				parsedByName.set(raw.name, extractBpModuleDeps(raw.body));
			}

			for (const entry of entries) {
				const deps = parsedByName.get(entry.name) ?? null;
				graph.byName.set(entry.name, { module: entry, deps });
				graph.stats.bpModulesIndexed++;
				if (!deps) continue;

				const bpDir = path.posix.dirname(file);
				for (const src of deps.srcs) {
					if (src.startsWith(":")) {
						pushUnique(graph.bySource, src, entry);
						continue;
					}
					const resolved = src.startsWith("/") ? src : path.posix.join(bpDir, src);
					pushUnique(graph.bySource, resolved, entry);
					graph.stats.sourcesIndexed++;
				}

				// Every prefix in the libs map is a reverse-dep edge.
				// `gradle_libs:` falls out for free.
				for (const depNames of deps.libs.values()) {
					for (const depName of depNames) pushUnique(graph.reverseDeps, depName, entry);
				}
			}
		}),
	);

	graph.stats.durationMs = Date.now() - start;
	return graph;
}

function pushUnique<K>(map: Map<K, ModuleEntry[]>, key: K, value: ModuleEntry): void {
	const list = map.get(key);
	if (!list) {
		map.set(key, [value]);
		return;
	}
	if (!list.some(m => m.name === value.name)) list.push(value);
}

/**
 * Find modules that include `srcPath` (workspace-relative) as a source.
 * Tries an exact-key lookup first, then falls back to a basename-only
 * lookup so `frameworks/foo/bar.cpp` still finds a module that listed
 * `bar.cpp` (Soong's bp `srcs:` is by-convention relative to the bp file).
 */
export function findSourceOwners(graph: BuildGraph, srcPath: string): ModuleEntry[] {
	const direct = graph.bySource.get(srcPath);
	if (direct) return direct;
	const basename = path.posix.basename(srcPath);
	const matches: ModuleEntry[] = [];
	const seen = new Set<string>();
	for (const [key, modules] of graph.bySource) {
		if (key === basename || key.endsWith(`/${basename}`)) {
			for (const m of modules) {
				if (seen.has(m.name)) continue;
				seen.add(m.name);
				matches.push(m);
			}
		}
	}
	return matches;
}

/**
 * Transitive reverse-deps for a module name. Returns every module that
 * directly OR indirectly depends on `name` via any `<prefix>_libs:`
 * edge. The generic libs map lets a `gradle_android_app` traverse
 * `gradle_libs:` here without special-casing.
 *
 * `defaults:` is excluded by design (mixin, not link).
 *
 * Bounded by `maxDepth` to keep AOSP-scale walks tractable.
 */
export function findReverseDeps(graph: BuildGraph, name: string, options: { maxDepth?: number } = {}): ModuleEntry[] {
	const maxDepth = options.maxDepth ?? 8;
	const out: ModuleEntry[] = [];
	const seen = new Set<string>([name]);
	const queue: Array<{ name: string; depth: number }> = [{ name, depth: 0 }];
	while (queue.length > 0) {
		const head = queue.shift();
		if (!head) break;
		if (head.depth >= maxDepth) continue;
		const directRevs = graph.reverseDeps.get(head.name) ?? [];
		for (const dep of directRevs) {
			if (seen.has(dep.name)) continue;
			seen.add(dep.name);
			out.push(dep);
			queue.push({ name: dep.name, depth: head.depth + 1 });
		}
	}
	return out;
}
