/**
 * Workspace scope override — optional YAML config that lets a user
 * override default indexer scope (indexedRoots, skipRoots, touchPoints)
 * on a per-workspace basis without editing source.
 *
 * Path: `<workspaceRoot>/.omp/scope.yaml` (single canonical location).
 *
 * Schema (all fields optional — when omitted, the default for that field
 * is preserved):
 *
 *   indexedRoots:
 *     - src
 *     - protos
 *   skipRoots:
 *     - generated
 *     - third_party
 *   touchPoints:
 *     - shared/types/api.ts
 *
 * Each declared field FULLY REPLACES the default for that field — no
 * smart-merging.
 *
 * The legacy `.iolaus/scope.yaml` path is no longer read; when present
 * but `.omp/scope.yaml` is not, a one-shot migration warning fires per
 * workspace per process.
 */

import * as fsSync from "node:fs";
import { join } from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

export interface ScopeOverride {
	indexedRoots?: string[];
	skipRoots?: string[];
	touchPoints?: string[];
}

/** Active config file OMP reads. */
export const SCOPE_CONFIG_PATH = ".omp/scope.yaml";
/** Legacy config file. Not read. */
export const LEGACY_SCOPE_CONFIG_PATH = ".iolaus/scope.yaml";

const warnedWorkspaces = new Set<string>();

/**
 * One-shot startup hook for the legacy `.iolaus/scope.yaml` config.
 *
 * The old config file at `<workspace>/.iolaus/scope.yaml` is no longer
 * read but looks authoritative, so a user can lose meaningful time
 * confirming OMP does not read it. When the legacy file is present and
 * the canonical `.omp/scope.yaml` is not, emit a single warning per
 * workspace per process with a copy-paste migration command.
 *
 * Cheap (two `existsSync` per workspace, no walk) and behavior-neutral.
 */
export function warnLegacyScopeConfigOnce(workspaceRoot: string): void {
	if (warnedWorkspaces.has(workspaceRoot)) return;
	warnedWorkspaces.add(workspaceRoot);
	const legacy = join(workspaceRoot, LEGACY_SCOPE_CONFIG_PATH);
	if (!fsSync.existsSync(legacy)) return;
	const current = join(workspaceRoot, SCOPE_CONFIG_PATH);
	if (fsSync.existsSync(current)) return;
	logger.warn(
		`legacy ${LEGACY_SCOPE_CONFIG_PATH} detected — OMP does NOT read it. Migrate with: mkdir -p ${join(workspaceRoot, ".omp")} && mv ${legacy} ${current}`,
		{ workspaceRoot, legacy, current: SCOPE_CONFIG_PATH },
	);
}

/** Test hook: clear the once-per-workspace guard. Not part of the public API. */
export function _resetLegacyConfigWarningForTests(): void {
	warnedWorkspaces.clear();
}

/**
 * Load the workspace scope override from `<workspaceRoot>/.omp/scope.yaml`.
 *
 * Returns null when the file is absent, malformed YAML, or not an object.
 * Also fires `warnLegacyScopeConfigOnce` for the legacy `.iolaus/scope.yaml`
 * shadow case.
 */
export async function loadScopeOverride(workspaceRoot: string): Promise<ScopeOverride | null> {
	warnLegacyScopeConfigOnce(workspaceRoot);
	const abs = join(workspaceRoot, SCOPE_CONFIG_PATH);
	const file = Bun.file(abs);
	let content: string;
	try {
		content = await file.text();
	} catch (err) {
		if (!isEnoent(err)) {
			logger.warn("loadScopeOverride: failed to read scope config", { abs, err });
		}
		return null;
	}
	let parsed: unknown;
	try {
		parsed = YAML.parse(content) as unknown;
	} catch {
		// Malformed YAML — treat as no override rather than crashing the tool.
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const p = parsed as Record<string, unknown>;
	const out: ScopeOverride = {};
	if (Array.isArray(p.indexedRoots)) {
		out.indexedRoots = p.indexedRoots.filter((x): x is string => typeof x === "string");
	}
	if (Array.isArray(p.skipRoots)) {
		out.skipRoots = p.skipRoots.filter((x): x is string => typeof x === "string");
	}
	if (Array.isArray(p.touchPoints)) {
		out.touchPoints = p.touchPoints.filter((x): x is string => typeof x === "string");
	}
	return out;
}
