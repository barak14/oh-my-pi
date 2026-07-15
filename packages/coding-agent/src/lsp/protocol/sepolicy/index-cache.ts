/**
 * Per-workspace cache for the `SepolicyIndex`.
 *
 * Wraps the protocol indexer-cache primitive. The cache key combines
 * the per-workspace cwd (handled by `getOrCompute`) with the sorted
 * NUL-joined absolute roots, so a session may legitimately ask for
 * different overlays (system-only, system+vendor, full discovery)
 * without collisions.
 *
 * Watched extensions: `.te` is the only suffix-bearing sepolicy file
 * type. The other shapes (`file_contexts`, `service_contexts`,
 * `property_contexts`, `genfs_contexts`, `te_macros*`) carry no
 * extension and the indexer-cache extension-keyed invalidation cannot
 * fire on writes through those paths. Callers that mutate those files
 * MUST call `resetSepolicyIndexCache(cwd)` explicitly. Documented
 * limitation; mirrors `services/indexer.ts`'s approach.
 */

import { clearWorkspace, getOrCompute, invalidateForFile } from "../indexer-cache";
import { buildSepolicyIndex } from "./index";
import type { SepolicyIndex } from "./types";

const NAMESPACE = "sepolicy";
/** Watched suffix shapes — only `.te` carries one. */
const WATCHED_EXTENSIONS: readonly string[] = [".te"];

/**
 * Lazy build + cache for `buildSepolicyIndex(roots)` keyed by `cwd`
 * plus the sorted-NUL-joined roots list. Repeat calls with the same
 * roots (regardless of input order) share a single in-flight build.
 */
export async function getOrBuildSepolicyIndex(
	cwd: string,
	roots?: string[],
	signal?: AbortSignal,
): Promise<SepolicyIndex> {
	const effective = roots && roots.length > 0 ? roots : [cwd];
	const key = cacheKey(effective);
	return getOrCompute(cwd, NAMESPACE, key, async () => {
		const value = await buildSepolicyIndex(effective, signal);
		return { value, watchedExtensions: WATCHED_EXTENSIONS };
	});
}

/**
 * Drop every cached sepolicy entry for `cwd`. Wired by `lsp reload` and
 * by tests that mutate sepolicy files between scenarios.
 *
 * Implementation note: we cannot scope the clear to the sepolicy
 * namespace via `invalidateForFile` (it is extension-keyed and would
 * also drop other namespaces' `.te`-watched entries — none today,
 * but we'd accidentally couple). `clearWorkspace` drops everything
 * for the workspace, which is the safe baseline since `lsp reload` is
 * already a "wipe everything" verb.
 */
export function resetSepolicyIndexCache(cwd: string): void {
	clearWorkspace(cwd);
}

/**
 * Narrow invalidation hook for the writethrough path: a `.te` write
 * drops every sepolicy cache entry for `cwd` (across all roots-keys).
 */
export function invalidateSepolicyOnTeWrite(cwd: string): void {
	invalidateForFile(cwd, "x.te");
}

/**
 * Sort-then-NUL-join. Sorting collapses argument-order differences;
 * the NUL separator is unambiguous because no filesystem path may
 * contain a NUL byte.
 */
function cacheKey(roots: string[]): string {
	return [...roots].sort().join("\0");
}
