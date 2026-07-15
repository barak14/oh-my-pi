/**
 * Per-workspace cache for the Gradle index.
 *
 * Mirrors `protocol/build-graph/index-cache.ts`. A `.gradle` or `.kts`
 * writethrough invalidates the cached index. The resolver's
 * `bpConsumers` aggregation reuses the bp index cache directly — no
 * separate cache layer here.
 */

import { getOrCompute, invalidateForFile } from "../indexer-cache";
import { buildGradleIndex } from "./index";
import type { GradleIndex } from "./types";

const WATCHED_EXTENSIONS: readonly string[] = [".gradle", ".kts"];
const NAMESPACE = "gradle";
const KEY = "index";

export async function getOrBuildGradleIndex(cwd: string): Promise<GradleIndex> {
	return getOrCompute(cwd, NAMESPACE, KEY, async () => {
		const value = await buildGradleIndex(cwd);
		return { value, watchedExtensions: WATCHED_EXTENSIONS };
	});
}

/**
 * Invalidate the Gradle index for `cwd`. Wraps `invalidateForFile`
 * against a synthetic `settings.gradle` path so the indexer-cache drops
 * every entry whose `watchedExtensions` includes `.gradle` (and `.kts`).
 */
export function resetGradleIndexCache(cwd: string): void {
	invalidateForFile(cwd, "settings.gradle");
	invalidateForFile(cwd, "settings.gradle.kts");
}
