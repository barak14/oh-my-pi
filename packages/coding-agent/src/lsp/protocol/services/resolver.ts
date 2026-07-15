/**
 * Services resolver — given a service name, join the rc / vintf / cpp
 * facts into a single `ServiceInfo` answer.
 *
 * Registrations require a targeted `.cpp` scan because they live in the
 * source dir of the service binary, not in the indexer's pre-built rc /
 * vintf maps. The resolver scopes the scan to a sensible directory derived
 * from the service binary name (via the bp module index) or to
 * caller-supplied `scanDirs`. Cross-references (e.g. mapping
 * `BinderService<X>::publish()` to `X::getServiceName()` return value)
 * are left for the agent via `outline` / `navigate`.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { getOrBuildIndex } from "../android-bp/index-cache";
import type { ModuleEntry, ModuleIndex } from "../android-bp/types";
import { findSourceOwners } from "../build-graph/build-graph";
import { getOrBuildBuildGraph } from "../build-graph/index-cache";
import type { BuildGraph } from "../build-graph/types";
import { getOrBuildServiceIndex } from "./index-cache";
import { findRegistrationSites } from "./registration-finder";
import type {
	HalDeclarationEntry,
	RegistrationSite,
	ResolverOptions,
	ServiceDefinitionEntry,
	ServiceIndex,
	ServiceInfo,
	ServiceRegistrationHit,
} from "./types";

const DEFAULT_FILE_BUDGET = 64;

interface ScanTarget {
	dir: string;
	via: "bp-module" | "manual";
	bpModule?: ModuleEntry;
}

/**
 * Look up a service name across the index and (optionally) the bp module
 * map. Returns a single `ServiceInfo` aggregating every fact we can offer.
 *
 * `options.cwd` is the workspace root the resolver scans against. When
 * `options.scanDirs` is omitted the resolver derives scan targets from
 * the bp module that builds each rc-defined binary.
 */
export async function resolveService(name: string, options: ResolverOptions): Promise<ServiceInfo> {
	const { cwd } = options;
	const index = await getOrBuildServiceIndex(cwd, options.signal);
	const definitions = index.services.get(name) ?? [];
	const hals = matchingHals(name, index);
	const notes: string[] = [];
	if (definitions.length === 0) notes.push(`no init.rc service named '${name}' found`);

	const useManual = !!(options.scanDirs && options.scanDirs.length > 0);
	let modules: ModuleIndex | null = null;
	let graph: BuildGraph | null = null;
	if (!useManual) {
		modules = await getOrBuildIndex(cwd, options.signal);
		graph = await getOrBuildBuildGraph(cwd, options.signal);
	}

	const scanTargets = computeScanTargets(definitions, options, modules);
	if (!useManual && scanTargets.length === 0 && definitions.length > 0) {
		notes.push(`no Android.bp module owns the binary path for '${name}' — registration-site scan skipped`);
	}

	const budget = options.fileBudget ?? DEFAULT_FILE_BUDGET;
	const seen = new Set<string>();
	const registrations: ServiceRegistrationHit[] = [];
	let scanned = 0;
	let budgetExhausted = false;
	outer: for (const target of scanTargets) {
		const absDir = path.isAbsolute(target.dir) ? target.dir : path.join(cwd, target.dir);
		for await (const cppPath of walkCppFiles(absDir)) {
			if (seen.has(cppPath)) continue;
			seen.add(cppPath);
			if (scanned >= budget) {
				budgetExhausted = true;
				break outer;
			}
			scanned++;
			let text: string;
			try {
				text = await Bun.file(cppPath).text();
			} catch (err) {
				if (isEnoent(err)) continue;
				continue;
			}
			const rel = path.relative(cwd, cppPath).split(path.sep).join("/");
			const found = findRegistrationSites(text, rel);
			const owner = ownerForFile(graph, rel, target.bpModule);
			for (const site of found.sites) {
				if (siteMatchesQuery(site, name, target.via)) {
					registrations.push({
						...site,
						file: rel,
						via: target.via,
						bpModule: owner,
					});
				}
			}
		}
	}
	if (budgetExhausted) {
		notes.push(`registration-site scan stopped at fileBudget=${budget}; pass options.fileBudget to widen`);
	}

	registrations.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));

	return { name, definitions, registrations, hals, notes };
}

function computeScanTargets(
	definitions: ServiceDefinitionEntry[],
	options: ResolverOptions,
	modules: ModuleIndex | null,
): ScanTarget[] {
	const targets: ScanTarget[] = [];
	if (options.scanDirs && options.scanDirs.length > 0) {
		for (const d of options.scanDirs) targets.push({ dir: d, via: "manual" });
		return targets;
	}
	if (!modules) return targets;
	const seenDirs = new Set<string>();
	for (const binary of uniqueBinaries(definitions)) {
		const basename = path.posix.basename(binary);
		const mod = modules.byName.get(basename);
		if (!mod) continue;
		const dir = path.posix.dirname(mod.file);
		if (seenDirs.has(dir)) continue;
		seenDirs.add(dir);
		targets.push({ dir, via: "bp-module", bpModule: mod });
	}
	return targets;
}

/** Resolve the registering module for a given .cpp via the build graph; fall back to the scan-target's module. */
function ownerForFile(
	graph: BuildGraph | null,
	relCppPath: string,
	fallback: ModuleEntry | undefined,
): ModuleEntry | undefined {
	if (!graph) return fallback;
	const owners = findSourceOwners(graph, relCppPath);
	if (owners.length === 0) return fallback;
	if (fallback) {
		const exact = owners.find(o => o.name === fallback.name);
		if (exact) return exact;
	}
	return owners[0];
}

function siteMatchesQuery(site: RegistrationSite, name: string, via: "bp-module" | "manual"): boolean {
	if (site.kind === "addService.literal") return site.name === name;
	if (via === "bp-module") return true;
	return site.expression.toLowerCase().includes(name.toLowerCase());
}

function uniqueBinaries(defs: ServiceDefinitionEntry[]): string[] {
	const seen = new Set<string>();
	for (const d of defs) seen.add(d.binary);
	return [...seen];
}

function matchingHals(name: string, index: ServiceIndex): HalDeclarationEntry[] {
	const lower = name.toLowerCase();
	const out: HalDeclarationEntry[] = [];
	for (const [fqn, halList] of index.hals) {
		const lastSeg = fqn.split(".").pop() ?? fqn;
		if (lastSeg.toLowerCase().includes(lower) || fqn.toLowerCase().includes(lower)) {
			out.push(...halList);
		}
	}
	return out;
}

async function* walkCppFiles(dir: string): AsyncGenerator<string> {
	let entries: { name: string; isDir: boolean; isFile: boolean }[];
	try {
		const raw = await fs.readdir(dir, { withFileTypes: true });
		entries = raw.map(e => ({ name: e.name, isDir: e.isDirectory(), isFile: e.isFile() }));
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.isDir) {
			if (entry.name === "out" || entry.name === ".git" || entry.name === "node_modules") continue;
			yield* walkCppFiles(path.join(dir, entry.name));
		} else if (entry.isFile && (entry.name.endsWith(".cpp") || entry.name.endsWith(".cc"))) {
			yield path.join(dir, entry.name);
		}
	}
}
