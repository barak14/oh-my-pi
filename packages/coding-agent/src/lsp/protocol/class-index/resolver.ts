/**
 * Pure FQN / short-name lookups against a `ClassIndex`.
 *
 * Same shape as the AIDL / HIDL resolvers — strict FQN match first,
 * fall back to short name. Multi-tree collisions surface as
 * `multipleRoots` so the caller can show every matching tree (the
 * gradle-vs-AOSP-framework hop).
 */

import type { ClassIndex, ClassLookupResult } from "./types";

export function lookupByName(index: ClassIndex, name: string): ClassLookupResult {
	const fqnHits = index.byFqn.get(name);
	if (fqnHits && fqnHits.length > 0) {
		const first = fqnHits[0];
		if (fqnHits.length === 1 && first) return { kind: "unique", entry: first };
		return { kind: "multipleRoots", entries: fqnHits };
	}

	const simpleHits = index.bySimpleName.get(name);
	if (!simpleHits || simpleHits.length === 0) return { kind: "notFound" };
	const onlyHit = simpleHits[0];
	if (simpleHits.length === 1 && onlyHit) return { kind: "unique", entry: onlyHit };

	const distinctFqns = new Set(simpleHits.map(h => h.fqn));
	if (distinctFqns.size === 1) return { kind: "multipleRoots", entries: simpleHits };
	return { kind: "ambiguousShortName", entries: simpleHits };
}
