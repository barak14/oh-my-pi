/**
 * Per-workspace cache for the `BuildGraph`.
 *
 * Built on top of the per-workspace `protocol/indexer-cache` so a `.bp`
 * or `.mk` writethrough invalidates the graph alongside the bp index.
 * `resetBuildGraphCache(cwd)` clears both the graph and the bp index
 * (since the graph's ModuleEntry refs would otherwise point at stale
 * data).
 */

import { getOrBuildIndex } from "../android-bp/index-cache";
import { getOrCompute, invalidateForFile } from "../indexer-cache";
import { buildBuildGraph } from "./build-graph";
import type { BuildGraph } from "./types";

const WATCHED_EXTENSIONS: readonly string[] = [".bp", ".mk"];
const NAMESPACE = "build-graph";
const KEY = "graph";

export async function getOrBuildBuildGraph(cwd: string, signal?: AbortSignal): Promise<BuildGraph> {
	return getOrCompute(cwd, NAMESPACE, KEY, async () => {
		const index = await getOrBuildIndex(cwd, signal);
		const value = await buildBuildGraph(cwd, index);
		return { value, watchedExtensions: WATCHED_EXTENSIONS };
	});
}

/**
 * Invalidate the build-graph for `cwd`. Resets the bp index too — the
 * graph's ModuleEntry refs would otherwise dangle against a rebuilt
 * index next call.
 */
export function resetBuildGraphCache(cwd: string): void {
	invalidateForFile(cwd, "Android.bp");
	invalidateForFile(cwd, "Android.mk");
}
