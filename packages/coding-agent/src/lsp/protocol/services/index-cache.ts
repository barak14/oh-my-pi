/**
 * Per-workspace cache for the services (rc + vintf) index.
 *
 * Built on top of the per-workspace `protocol/indexer-cache` so writethrough
 * invalidates any `.rc` / `.xml` change. `resetServiceIndexCache(cwd)`
 * clears the entry; called by `lsp reload`.
 *
 * Mirrors the shape of `protocol/build-graph/index-cache.ts`.
 */

import { getOrCompute, invalidateForFile } from "../indexer-cache";
import { loadScopeOverride } from "../scope-config";
import { buildServiceIndex, type ServicesIndexerConfig } from "./indexer";
import type { ServiceIndex } from "./types";

const WATCHED_EXTENSIONS: readonly string[] = [".rc", ".xml"];
const NAMESPACE = "services";
const KEY = "service-index";

export async function getOrBuildServiceIndex(cwd: string, signal?: AbortSignal): Promise<ServiceIndex> {
	return getOrCompute(cwd, NAMESPACE, KEY, async () => {
		const override = await loadScopeOverride(cwd);
		const config: ServicesIndexerConfig = {
			workspaceRoot: cwd,
			indexedRoots: override?.indexedRoots ?? null,
			skipRoots: override?.skipRoots ?? null,
		};
		const value = await buildServiceIndex(config, signal);
		return { value, watchedExtensions: WATCHED_EXTENSIONS };
	});
}

/**
 * Invalidate the services index for `cwd`. Wraps `invalidateForFile`
 * against synthetic `*.rc` / `manifest.xml` paths so the indexer-cache
 * drops every entry whose `watchedExtensions` includes those.
 */
export function resetServiceIndexCache(cwd: string): void {
	invalidateForFile(cwd, "init.rc");
	invalidateForFile(cwd, "manifest.xml");
}
