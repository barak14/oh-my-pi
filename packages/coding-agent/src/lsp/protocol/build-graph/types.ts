/**
 * Shared types for the build-graph layer.
 *
 * `BpModuleDeps.libs` is a generic `prefix → string[]`
 * map, not a fixed set of named fields.
 * `ModuleNodeKind` is re-exported from android-bp/types so
 * graph consumers don't reach across families to discriminate Soong
 * Gradle-plugin nodes.
 */

import type { ModuleEntry, ModuleNodeKind } from "../android-bp/types";

export type { ModuleNodeKind };

/**
 * Per-body field extraction: `libs` is a generic
 * prefix-keyed map of every `<prefix>_libs:` array in the body.
 */
export interface BpModuleDeps {
	srcs: string[];
	/**
	 * Prefix → list of module-name strings. Includes the historical
	 * `static`, `shared`, `whole_static`, `header`, `gradle` prefixes
	 * plus any future plugin-specific prefix found in the body.
	 */
	libs: Map<string, string[]>;
	defaults: string[];
}

export interface ModuleDepsEntry {
	module: ModuleEntry;
	/** Parsed deps for bp modules. `null` for .mk modules (graph treats them as sinks). */
	deps: BpModuleDeps | null;
}

export interface BuildGraph {
	byName: Map<string, ModuleDepsEntry>;
	/**
	 * Source-file path (workspace-relative, joined to the bp file's
	 * directory) → modules that include it in `srcs:`.
	 */
	bySource: Map<string, ModuleEntry[]>;
	/**
	 * Reverse-dep edges: dep name → modules that depend on it via any
	 * `<prefix>_libs:` field. A
	 * `gradle_libs:` consumer is reachable through the same map as a
	 * `static_libs:` consumer with no special-casing.
	 *
	 * `defaults:` is intentionally excluded (mixin, not a link-time dep).
	 */
	reverseDeps: Map<string, ModuleEntry[]>;
	stats: {
		bpModulesIndexed: number;
		mkModulesSkipped: number;
		sourcesIndexed: number;
		durationMs: number;
	};
}
