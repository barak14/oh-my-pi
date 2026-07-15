/**
 * Per-workspace indexer cache for protocol pivots (JNI, HIDL, gRPC, AIDL).
 *
 * Caches things like "candidate `.cpp` files matching the AOSP convention
 * `<class_path>_<Class>.cpp`" so successive `protocol` calls don't re-walk
 * the workspace. Keyed by `(cwd, namespace, key)`.
 *
 * Lifecycle:
 *   - Cleared by `lsp reload` (full workspace clear via `clearWorkspace`).
 *   - Cleared per-language entry by writethrough when a file with a
 *     matching extension changes (`invalidateForFile`).
 *
 * Entries are intentionally string-keyed and unbounded in count — the
 * first AOSP workspace pass populates a few dozen entries and then the
 * cache hovers there; we don't expect cache pressure to matter at this
 * scale. Revisit if it does.
 */

interface CacheEntry<T> {
	value: T;
	/** Extensions that, if changed, invalidate this entry. */
	watchedExtensions: ReadonlySet<string>;
}

// Map<cwd, Map<`${namespace}:${key}`, CacheEntry>>
const caches = new Map<string, Map<string, CacheEntry<unknown>>>();

function ensureCache(cwd: string): Map<string, CacheEntry<unknown>> {
	let cache = caches.get(cwd);
	if (!cache) {
		cache = new Map();
		caches.set(cwd, cache);
	}
	return cache;
}

function makeKey(namespace: string, key: string): string {
	return `${namespace}:${key}`;
}

/**
 * Read a cached value or compute and cache it. The compute function
 * returns the value plus the set of file extensions whose change should
 * invalidate the entry.
 */
export async function getOrCompute<T>(
	cwd: string,
	namespace: string,
	key: string,
	compute: () => Promise<{ value: T; watchedExtensions: Iterable<string> }>,
): Promise<T> {
	const cache = ensureCache(cwd);
	const fullKey = makeKey(namespace, key);
	const hit = cache.get(fullKey);
	if (hit) return hit.value as T;
	const computed = await compute();
	cache.set(fullKey, {
		value: computed.value,
		watchedExtensions: new Set(computed.watchedExtensions),
	});
	return computed.value;
}

/**
 * Drop every cached entry for `cwd`. Called by `lsp reload`.
 */
export function clearWorkspace(cwd: string): void {
	caches.delete(cwd);
}

/**
 * Drop every cache entry for `cwd` whose `watchedExtensions` contains
 * the file's extension. Called by writethrough.
 */
export function invalidateForFile(cwd: string, filePath: string): void {
	const cache = caches.get(cwd);
	if (!cache) return;
	const dot = filePath.lastIndexOf(".");
	if (dot < 0) return;
	const ext = filePath.slice(dot).toLowerCase();
	for (const [key, entry] of cache) {
		if (entry.watchedExtensions.has(ext)) cache.delete(key);
	}
}

/**
 * Drop every cache entry across every workspace. Test-only helper.
 */
export function clearAllForTest(): void {
	caches.clear();
}
