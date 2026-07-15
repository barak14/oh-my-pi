/**
 * Source-path → Gradle module → bp consumer resolver.
 *
 * Pipeline:
 *   1. Resolve the source path to absolute (cwd-anchored).
 *   2. Look up the enclosing Gradle module via the workspace index;
 *      fall back to a directory walk when the source lives outside any
 *      declared `include()` but still has a `build.gradle*` ancestor.
 *   3. Aggregate bp consumer modules whose `srcs:` field literally
 *      mentions the source path. Glob expansion is intentionally out of
 *      scope.
 */

import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { getOrBuildIndex } from "../android-bp/index-cache";
import { extractAllBpModuleBodies, extractBpModuleDeps } from "../build-graph/bp-module-deps";
import { findNearestBuildFile } from "./find-build-file";
import { getOrBuildGradleIndex } from "./index-cache";
import type { GradleDiagnostic, GradleIndex, GradleModule, GradleSourceResolution } from "./types";

export async function resolveGradleSource(cwd: string, sourcePath: string): Promise<GradleSourceResolution> {
	const absSourcePath = path.resolve(cwd, sourcePath);
	const diagnostics: GradleDiagnostic[] = [];
	const index = await getOrBuildGradleIndex(cwd);
	diagnostics.push(...index.diagnostics);

	const module = await locateModule(absSourcePath, index);
	if (module === null) {
		return { sourcePath: absSourcePath, module: null, bpConsumers: [], diagnostics };
	}

	const bpConsumers = await aggregateBpConsumers(cwd, absSourcePath, diagnostics);
	return { sourcePath: absSourcePath, module, bpConsumers, diagnostics };
}

async function locateModule(absSourcePath: string, index: GradleIndex): Promise<GradleModule | null> {
	let best: GradleModule | null = null;
	let bestLen = -1;
	for (const mod of index.modules.values()) {
		if (!isPathPrefix(mod.projectDir, absSourcePath)) continue;
		if (mod.projectDir.length > bestLen) {
			best = mod;
			bestLen = mod.projectDir.length;
		}
	}
	if (best !== null) return best;

	const fallbackBuildFile = await findNearestBuildFile(absSourcePath, index.settingsRoot);
	if (fallbackBuildFile === null) return null;
	const projectDir = path.dirname(fallbackBuildFile);
	return {
		name: path.basename(projectDir),
		projectDir,
		buildFile: fallbackBuildFile,
		declared: false,
	};
}

function isPathPrefix(prefix: string, target: string): boolean {
	const a = path.resolve(prefix);
	const b = path.resolve(target);
	if (a === b) return true;
	const rel = path.relative(a, b);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function aggregateBpConsumers(
	cwd: string,
	absSourcePath: string,
	diagnostics: GradleDiagnostic[],
): Promise<string[]> {
	const bpIndex = await getOrBuildIndex(cwd);
	const entriesByFile = new Map<string, string[]>();
	for (const entry of bpIndex.entries) {
		if (entry.source !== "bp") continue;
		const list = entriesByFile.get(entry.file);
		if (list) list.push(entry.name);
		else entriesByFile.set(entry.file, [entry.name]);
	}

	const matches: string[] = [];
	const seen = new Set<string>();
	await Promise.all(
		[...entriesByFile.entries()].map(async ([file, names]) => {
			const abs = path.isAbsolute(file) ? file : path.join(cwd, file);
			let text: string;
			try {
				text = await Bun.file(abs).text();
			} catch (err) {
				if (!isEnoent(err)) throw err;
				diagnostics.push({
					severity: "warn",
					file,
					line: 0,
					message: "bp file disappeared between index and resolve.",
				});
				return;
			}
			const bodies = extractAllBpModuleBodies(text);
			const wanted = new Set(names);
			for (const raw of bodies) {
				if (!raw.name || !wanted.has(raw.name)) continue;
				const deps = extractBpModuleDeps(raw.body);
				if (!srcsCover(deps.srcs, absSourcePath)) continue;
				if (seen.has(raw.name)) continue;
				seen.add(raw.name);
				matches.push(raw.name);
			}
		}),
	);
	matches.sort();
	return matches;
}

function srcsCover(srcs: readonly string[], absSourcePath: string): boolean {
	for (const src of srcs) {
		if (src.length === 0) continue;
		if (absSourcePath.includes(src)) return true;
	}
	return false;
}
