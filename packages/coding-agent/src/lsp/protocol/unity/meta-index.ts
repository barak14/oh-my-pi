import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { UnityIndexDiagnostic, UnityMetaIndex } from "./types";

export type UnityPathFilter = (workspaceRelativePath: string) => boolean;

function normalizeRelative(value: string): string {
	return value.split(path.sep).join("/");
}

async function listScriptMetaFiles(root: string, signal: AbortSignal | undefined, out: string[]): Promise<void> {
	const directories = [root];
	while (directories.length > 0 && !signal?.aborted) {
		const directory = directories.pop();
		if (!directory) continue;
		try {
			const entries = await fs.readdir(directory, { withFileTypes: true });
			for (const entry of entries) {
				const absolute = path.join(directory, entry.name);
				if (entry.isDirectory()) directories.push(absolute);
				else if (entry.isFile() && entry.name.endsWith(".cs.meta")) out.push(absolute);
			}
		} catch {
			// A missing Assets/ or Packages/ root is normal; unreadable subtrees are skipped.
		}
	}
}

export function parseUnityMetaGuid(text: string): string | null {
	const match = /(?:^|\r?\n)guid:\s*([A-Za-z0-9]+)\s*(?:\r?\n|$)/.exec(text);
	return match?.[1] ?? null;
}

export async function buildUnityMetaIndex(
	cwd: string,
	signal?: AbortSignal,
	include: UnityPathFilter = () => true,
): Promise<UnityMetaIndex> {
	const guidToScript = new Map<string, string>();
	const scriptToGuid = new Map<string, string>();
	const diagnostics: UnityIndexDiagnostic[] = [];
	const absoluteMetaFiles: string[] = [];
	await Promise.all(
		["Assets", "Packages"].map(root => listScriptMetaFiles(path.join(cwd, root), signal, absoluteMetaFiles)),
	);
	absoluteMetaFiles.sort();

	let filesScanned = 0;
	for (const absoluteMeta of absoluteMetaFiles) {
		if (signal?.aborted) break;
		const relativeMeta = normalizeRelative(path.relative(cwd, absoluteMeta));
		if (!include(relativeMeta)) continue;
		filesScanned++;
		let text: string;
		try {
			text = await Bun.file(absoluteMeta).text();
		} catch (error) {
			diagnostics.push({
				severity: "warning",
				file: relativeMeta,
				message: `read failed: ${error instanceof Error ? error.message : String(error)}`,
			});
			continue;
		}
		const guid = parseUnityMetaGuid(text);
		if (!guid) {
			diagnostics.push({ severity: "warning", file: relativeMeta, message: "script .meta file has no guid line" });
			continue;
		}
		const scriptPath = relativeMeta.slice(0, -".meta".length);
		const previous = guidToScript.get(guid);
		if (previous && previous !== scriptPath) {
			diagnostics.push({
				severity: "warning",
				file: relativeMeta,
				message: `duplicate script guid ${guid} also belongs to ${previous}`,
			});
			continue;
		}
		guidToScript.set(guid, scriptPath);
		scriptToGuid.set(scriptPath, guid);
	}
	return { guidToScript, scriptToGuid, diagnostics, filesScanned };
}
