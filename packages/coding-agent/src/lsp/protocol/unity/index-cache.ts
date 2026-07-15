import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getOrCompute } from "../indexer-cache";
import { loadScopeOverride } from "../scope-config";
import { parseUnityAnimationFile } from "./anim-parser";
import { buildUnityMetaIndex } from "./meta-index";
import { scanUnityStringDispatch } from "./string-dispatch";
import type { UnityIndex, UnityIndexDiagnostic, UnityStringDispatchSite } from "./types";
import { parseUnityYamlFile } from "./yaml-parser";

const WATCHED_EXTENSIONS: ReadonlyArray<string> = [".meta", ".unity", ".prefab", ".anim", ".cs"];
const INDEXED_EXTENSIONS: Readonly<Record<string, true>> = {
	".unity": true,
	".prefab": true,
	".anim": true,
	".cs": true,
};
const ROOT_SKIPPED_DIRECTORIES: Readonly<Record<string, true>> = {
	Library: true,
	Temp: true,
	Logs: true,
	obj: true,
	bin: true,
};

function normalizeRelative(value: string): string {
	return value.split(path.sep).join("/");
}

function normalizeScopeRoot(root: string): string {
	let normalized = normalizeRelative(root).trim();
	if (normalized === "." || normalized === "./") return "";
	if (normalized.startsWith("./")) normalized = normalized.slice(2);
	if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
	return normalized;
}

export function unityScopePredicate(
	indexedRoots: string[] | null,
	skipRoots: string[] | null,
): (workspaceRelativePath: string) => boolean {
	const indexed = indexedRoots?.map(normalizeScopeRoot) ?? null;
	const skipped = skipRoots?.map(normalizeScopeRoot) ?? null;
	return workspaceRelativePath => {
		const normalized = normalizeRelative(workspaceRelativePath);
		if (indexed && indexed.length > 0) {
			const inScope = indexed.some(root => root === "" || normalized === root || normalized.startsWith(`${root}/`));
			if (!inScope) return false;
		}
		if (skipped && skipped.length > 0) {
			const excluded = skipped.some(
				root => root !== "" && (normalized === root || normalized.startsWith(`${root}/`)),
			);
			if (excluded) return false;
		}
		return true;
	};
}

async function listIndexableFiles(cwd: string, signal: AbortSignal | undefined, out: string[]): Promise<void> {
	const directories = [cwd];
	while (directories.length > 0 && !signal?.aborted) {
		const directory = directories.pop();
		if (!directory) continue;
		try {
			const entries = await fs.readdir(directory, { withFileTypes: true });
			for (const entry of entries) {
				const absolute = path.join(directory, entry.name);
				if (entry.isDirectory()) {
					const alwaysSkipped = entry.name === ".git" || entry.name === "node_modules";
					const generatedRoot = directory === cwd && ROOT_SKIPPED_DIRECTORIES[entry.name];
					if (!alwaysSkipped && !generatedRoot) directories.push(absolute);
					continue;
				}
				if (!entry.isFile()) continue;
				const extension = path.extname(entry.name).toLowerCase();
				if (INDEXED_EXTENSIONS[extension]) out.push(normalizeRelative(path.relative(cwd, absolute)));
			}
		} catch {
			// Unreadable subtrees are diagnosed only when a selected asset itself cannot be read.
		}
	}
}

async function fileExists(file: string): Promise<boolean> {
	try {
		return (await fs.stat(file)).isFile();
	} catch {
		return false;
	}
}

async function buildUnityIndex(cwd: string, signal: AbortSignal | undefined): Promise<UnityIndex> {
	const override = await loadScopeOverride(cwd);
	const inScope = unityScopePredicate(override?.indexedRoots ?? null, override?.skipRoots ?? null);
	const allFiles: string[] = [];
	await listIndexableFiles(cwd, signal, allFiles);
	const files = allFiles.filter(inScope).sort();
	const meta = await buildUnityMetaIndex(cwd, signal, inScope);
	const components: UnityIndex["components"] = [];
	const persistentCalls: UnityIndex["persistentCalls"] = [];
	const animationEvents: UnityIndex["animationEvents"] = [];
	const stringDispatchByMethod = new Map<string, UnityStringDispatchSite[]>();
	const diagnostics: UnityIndexDiagnostic[] = [...meta.diagnostics];
	let yamlFiles = 0;
	let animationFiles = 0;
	let csharpFiles = 0;

	for (const file of files) {
		if (signal?.aborted) break;
		const extension = path.extname(file).toLowerCase();
		const absolute = path.join(cwd, file);
		try {
			if (extension === ".unity" || extension === ".prefab") {
				yamlFiles++;
				const parsed = await parseUnityYamlFile(absolute, file);
				components.push(...parsed.components);
				for (const component of parsed.components) persistentCalls.push(...component.persistentCalls);
				diagnostics.push(...parsed.diagnostics);
			} else if (extension === ".anim") {
				animationFiles++;
				const parsed = await parseUnityAnimationFile(absolute, file);
				animationEvents.push(...parsed.events);
				diagnostics.push(...parsed.diagnostics);
			} else if (extension === ".cs") {
				csharpFiles++;
				const text = await Bun.file(absolute).text();
				for (const site of scanUnityStringDispatch(text, file)) {
					const bucket = stringDispatchByMethod.get(site.methodName) ?? [];
					bucket.push(site);
					stringDispatchByMethod.set(site.methodName, bucket);
				}
			}
		} catch (error) {
			diagnostics.push({
				severity: "warning",
				file,
				message: `read failed: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}

	components.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
	persistentCalls.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
	animationEvents.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
	for (const sites of stringDispatchByMethod.values())
		sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
	const projectVersionFilePresent = await fileExists(path.join(cwd, "ProjectSettings", "ProjectVersion.txt"));
	const unitySceneFilesInScope = files.filter(file => file.endsWith(".unity")).length;
	let stringDispatchSites = 0;
	for (const sites of stringDispatchByMethod.values()) stringDispatchSites += sites.length;

	return {
		isUnityWorkspace: projectVersionFilePresent || unitySceneFilesInScope > 0,
		projectVersionFilePresent,
		unitySceneFilesInScope,
		guidToScript: meta.guidToScript,
		scriptToGuid: meta.scriptToGuid,
		components,
		persistentCalls,
		animationEvents,
		stringDispatchByMethod,
		diagnostics,
		stats: {
			metaFiles: meta.filesScanned,
			yamlFiles,
			animationFiles,
			csharpFiles,
			components: components.length,
			persistentCalls: persistentCalls.length,
			animationEvents: animationEvents.length,
			stringDispatchSites,
		},
	};
}

export async function getUnityIndex(cwd: string, signal?: AbortSignal): Promise<UnityIndex> {
	return getOrCompute(cwd, "unity", "workspace-index", async () => ({
		value: await buildUnityIndex(cwd, signal),
		watchedExtensions: WATCHED_EXTENSIONS,
	}));
}
