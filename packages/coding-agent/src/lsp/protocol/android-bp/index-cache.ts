/**
 * Per-workspace cache for the Android.bp / Android.mk module index.
 *
 * Single in-flight `Promise<ModuleIndex>` per workspace `cwd`. Built on
 * top of the per-workspace `protocol/indexer-cache` so writethrough
 * invalidates any `.bp` / `.mk` change. `resetBpIndexCache(cwd)` clears
 * the entry; the build-graph cache hooks the same reset path so a stale
 * ModuleEntry never leaks into the graph.
 */

import { getOrCompute, invalidateForFile } from "../indexer-cache";
import { loadScopeOverride } from "../scope-config";
import { type BpIndexerConfig, buildModuleIndex } from "./indexer";
import type { ModuleIndex } from "./types";

const WATCHED_EXTENSIONS: readonly string[] = [".bp", ".mk"];
const NAMESPACE = "android-bp";
const KEY = "module-index";

export async function getOrBuildIndex(cwd: string, signal?: AbortSignal): Promise<ModuleIndex> {
	return getOrCompute(cwd, NAMESPACE, KEY, async () => {
		const override = await loadScopeOverride(cwd);
		const config: BpIndexerConfig = {
			workspaceRoot: cwd,
			indexedRoots: override?.indexedRoots ?? null,
			skipRoots: override?.skipRoots ?? null,
		};
		const value = await buildModuleIndex(config, signal);
		return { value, watchedExtensions: WATCHED_EXTENSIONS };
	});
}

/**
 * Invalidate the bp index for `cwd`. Wraps `invalidateForFile` against
 * a synthetic `Android.bp` path so the indexer-cache drops every entry
 * whose `watchedExtensions` includes `.bp` (and by extension `.mk`).
 */
export function resetBpIndexCache(cwd: string): void {
	invalidateForFile(cwd, "Android.bp");
	invalidateForFile(cwd, "Android.mk");
}
