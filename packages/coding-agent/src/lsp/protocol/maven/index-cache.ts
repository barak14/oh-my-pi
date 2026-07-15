/**
 * Per-workspace cache for the `MavenBridge`.
 *
 * Mirrors `protocol/build-graph/index-cache.ts` shape. The bridge
 * derives from both the bp index (for module metadata + emitted-coord
 * fields) and `build.gradle*` sources (for declared deps), so we
 * watch `.gradle` and `.gradle.kts` plus the bp file extensions to
 * invalidate. `resetMavenBridgeCache(cwd)` also resets the underlying
 * bp index — the bridge holds references to ModuleEntry objects from
 * it.
 */

import { getOrCompute, invalidateForFile } from "../indexer-cache";
import { buildMavenBridge } from "./bridge";
import type { MavenBridge } from "./types";

const WATCHED_EXTENSIONS: readonly string[] = [".gradle", ".kts", ".bp", ".mk"];
const NAMESPACE = "maven-bridge";
const KEY = "bridge";

export async function getOrBuildMavenBridge(cwd: string, signal?: AbortSignal): Promise<MavenBridge> {
	return getOrCompute(cwd, NAMESPACE, KEY, async () => {
		const value = await buildMavenBridge(cwd, signal);
		return { value, watchedExtensions: WATCHED_EXTENSIONS };
	});
}

/**
 * Invalidate the maven-bridge for `cwd`. Resets the bp index too —
 * the bridge re-reads bp file bodies and depends on the index's
 * ModuleEntry list.
 */
export function resetMavenBridgeCache(cwd: string): void {
	invalidateForFile(cwd, "build.gradle");
	invalidateForFile(cwd, "build.gradle.kts");
	invalidateForFile(cwd, "Android.bp");
	invalidateForFile(cwd, "Android.mk");
}
