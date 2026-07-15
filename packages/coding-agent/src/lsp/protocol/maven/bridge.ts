/**
 * Maven coordinate bridge composer.
 *
 * Walks every `gradle_android_app` and `gradle_android_library` entry
 * in the bp index, finds the neighbouring `build.gradle` /
 * `build.gradle.kts` (same dir, then walk up at most 2 dirs), parses
 * declared deps from it, and asks the bp body for its emitted coord.
 * Returns the combined `MavenBridge` plus a merged diagnostics list.
 *
 * The bridge sits one layer above the bp index and re-reads the bp
 * file source itself (the bp parser doesn't capture body fields — see
 * `build-graph/build-graph.ts` for the same workaround). Every bp file
 * that contains a gradle_android_* module is read at most once.
 */

import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { getOrBuildIndex } from "../android-bp/index-cache";
import type { ModuleEntry } from "../android-bp/types";
import { extractAllBpModuleBodies } from "../build-graph/bp-module-deps";
import { extractEmittedCoord } from "./bp-coord-extractor";
import { parseGradleDependencies } from "./parser";
import type { DeclaredDependency, MavenBridge, MavenCoord, MavenDiagnostic } from "./types";

const GRADLE_FILE_NAMES: readonly string[] = ["build.gradle", "build.gradle.kts"];
const MAX_PARENT_HOPS = 2;

export async function buildMavenBridge(cwd: string, signal?: AbortSignal): Promise<MavenBridge> {
	const index = await getOrBuildIndex(cwd, signal);
	const declared = new Map<string, DeclaredDependency[]>();
	const produced = new Map<string, MavenCoord>();
	const diagnostics: MavenDiagnostic[] = [];

	const gradleEntries = index.entries.filter(isGradleModule);
	const bpFilesNeeded = new Set<string>();
	for (const entry of gradleEntries) bpFilesNeeded.add(entry.file);

	// Cache bp-file body slices keyed by (file, moduleName).
	const bpBodiesByFile = new Map<string, Map<string, { body: string; line: number }>>();
	await Promise.all(
		[...bpFilesNeeded].map(async file => {
			const abs = path.isAbsolute(file) ? file : path.join(cwd, file);
			const text = await readFileOrNull(abs);
			if (text === null) return;
			const bodies = extractAllBpModuleBodies(text);
			const map = new Map<string, { body: string; line: number }>();
			for (const raw of bodies) {
				if (!raw.name) continue;
				map.set(raw.name, { body: raw.body, line: raw.line });
			}
			bpBodiesByFile.set(file, map);
		}),
	);

	// Cache parsed build.gradle* per absolute path (multiple bp modules
	// in the same dir share one file).
	const gradleParseCache = new Map<string, { deps: DeclaredDependency[]; diagnostics: MavenDiagnostic[] }>();
	const gradleDiagsEmitted = new Set<string>();

	for (const entry of gradleEntries) {
		// Step 1: producer's emitted coord (libraries only).
		if (entry.type === "gradle_android_library") {
			const bodies = bpBodiesByFile.get(entry.file);
			const slice = bodies?.get(entry.name);
			if (slice) {
				const { coord, diagnostics: diag } = extractEmittedCoord({
					name: entry.name,
					body: slice.body,
					file: entry.file,
					line: slice.line,
				});
				diagnostics.push(...diag);
				if (coord) produced.set(entry.name, coord);
			}
		}

		// Step 2: consumer's / producer's declared deps via neighbouring build.gradle*.
		const gradleFile = await findNeighbourGradleFile(cwd, entry);
		if (!gradleFile) {
			diagnostics.push({
				severity: "warn",
				file: entry.file,
				line: entry.line,
				message: `${entry.name} has no neighbouring build.gradle / build.gradle.kts`,
			});
			continue;
		}
		let parsed = gradleParseCache.get(gradleFile.abs);
		if (!parsed) {
			const text = await readFileOrNull(gradleFile.abs);
			if (text === null) {
				diagnostics.push({
					severity: "warn",
					file: gradleFile.rel,
					line: 1,
					message: `${gradleFile.rel} disappeared between discovery and read`,
				});
				continue;
			}
			parsed = parseGradleDependencies(text, gradleFile.rel);
			gradleParseCache.set(gradleFile.abs, parsed);
		}
		if (parsed.deps.length > 0) {
			const existing = declared.get(entry.name);
			if (existing) existing.push(...parsed.deps);
			else declared.set(entry.name, [...parsed.deps]);
		}
		if (parsed.diagnostics.length > 0 && !gradleDiagsEmitted.has(gradleFile.abs)) {
			diagnostics.push(...parsed.diagnostics);
			gradleDiagsEmitted.add(gradleFile.abs);
		}
	}

	return { declared, produced, diagnostics };
}

function isGradleModule(entry: ModuleEntry): boolean {
	return entry.source === "bp" && (entry.type === "gradle_android_app" || entry.type === "gradle_android_library");
}

interface NeighbourGradleFile {
	/** Absolute path on disk. */
	abs: string;
	/** Workspace-relative path with forward slashes (for diagnostics). */
	rel: string;
}

async function findNeighbourGradleFile(cwd: string, entry: ModuleEntry): Promise<NeighbourGradleFile | null> {
	const startDir = path.posix.dirname(entry.file);
	let relDir = startDir;
	for (let hop = 0; hop <= MAX_PARENT_HOPS; hop++) {
		for (const name of GRADLE_FILE_NAMES) {
			const rel = relDir === "." || relDir === "" ? name : `${relDir}/${name}`;
			const abs = path.join(cwd, rel);
			if (await fileExists(abs)) return { abs, rel };
		}
		if (relDir === "." || relDir === "") break;
		const parent = path.posix.dirname(relDir);
		if (parent === relDir) break;
		relDir = parent;
	}
	return null;
}

async function fileExists(abs: string): Promise<boolean> {
	try {
		await Bun.file(abs).text();
		return true;
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
}

async function readFileOrNull(abs: string): Promise<string | null> {
	try {
		return await Bun.file(abs).text();
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}
