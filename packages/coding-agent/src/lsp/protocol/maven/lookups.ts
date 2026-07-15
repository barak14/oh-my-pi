/**
 * Public query helpers over a `MavenBridge`.
 *
 * Each helper is a small one-shot lookup so callers hit a stable surface
 * rather than poking at `bridge.declared` / `bridge.produced` directly.
 */

import type { DeclaredDependency, MavenBridge, MavenCoord } from "./types";

/**
 * Names of the `gradle_android_app` modules that declare a dependency
 * on the library named `libName`. Match strategy:
 *   - If we resolved `libName`'s emitted coord, match dependencies by
 *     `group + ":" + artifact` (version-agnostic).
 *   - Otherwise fall back to bare module-name matching against the
 *     dependency's artifact (covers the
 *     `extractEmittedCoord` no-coord fallback).
 */
export function consumersOf(bridge: MavenBridge, libName: string): string[] {
	const producedCoord = bridge.produced.get(libName) ?? null;
	const consumers: string[] = [];
	for (const [name, deps] of bridge.declared) {
		if (matchesAny(deps, libName, producedCoord)) consumers.push(name);
	}
	consumers.sort();
	return consumers;
}

function matchesAny(deps: DeclaredDependency[], libName: string, producedCoord: MavenCoord | null): boolean {
	for (const dep of deps) {
		if (producedCoord && coordMatches(dep.coord, producedCoord)) return true;
		if (!producedCoord && dep.coord.artifact === libName) return true;
	}
	return false;
}

function coordMatches(a: MavenCoord, b: MavenCoord): boolean {
	// `a.group === ""` is the no-group fallback case — treat it as a
	// match when artifact lines up so the bridge still works.
	if (a.artifact !== b.artifact) return false;
	if (a.group === "" || b.group === "") return true;
	return a.group === b.group;
}

/** Direct lookup: emitted GAV for a `gradle_android_library`. */
export function coordOf(bridge: MavenBridge, libName: string): MavenCoord | null {
	return bridge.produced.get(libName) ?? null;
}

/** Direct lookup: declared deps for a `gradle_android_app` (or library). */
export function declaredCoordsOf(bridge: MavenBridge, appName: string): DeclaredDependency[] {
	return bridge.declared.get(appName) ?? [];
}
