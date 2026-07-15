/**
 * Per-workspace cache for the Java + Kotlin class-FQN index.
 *
 * Single in-flight `Promise<ClassIndex>` per workspace `cwd`. Built on
 * top of the per-workspace `protocol/indexer-cache` so a `.java` /
 * `.kt` writethrough invalidates the index. `resetClassIndexCache(cwd)`
 * clears the entry by routing through `invalidateForFile` against
 * synthetic paths covering both watched extensions.
 */

import { getOrCompute, invalidateForFile } from "../indexer-cache";
import { loadScopeOverride } from "../scope-config";
import { buildClassIndex } from "./indexer";
import type { ClassIndex, ClassIndexerConfig } from "./types";

const WATCHED_EXTENSIONS: readonly string[] = [".java", ".kt"];
const NAMESPACE = "class-index";
const KEY = "class-index";

export async function getOrBuildClassIndex(cwd: string, signal?: AbortSignal): Promise<ClassIndex> {
	return getOrCompute(cwd, NAMESPACE, KEY, async () => {
		const override = await loadScopeOverride(cwd);
		const config: ClassIndexerConfig = {
			workspaceRoot: cwd,
			indexedRoots: override?.indexedRoots ?? null,
			skipRoots: override?.skipRoots ?? null,
		};
		const value = await buildClassIndex(config, signal);
		return { value, watchedExtensions: WATCHED_EXTENSIONS };
	});
}

/**
 * Invalidate the class index for `cwd`. Wraps `invalidateForFile`
 * against synthetic `.java` / `.kt` paths so the indexer-cache drops
 * every entry whose `watchedExtensions` includes either extension.
 */
export function resetClassIndexCache(cwd: string): void {
	invalidateForFile(cwd, "x.java");
	invalidateForFile(cwd, "x.kt");
}
