/**
 * HIDL workspace scanner — walks the workspace for `.hal` files,
 * parses each, and keys the results by versioned interface FQN +
 * short name.
 *
 * Mirrors the JNI `getDynamicScanCandidates` pattern: pi-natives grep
 * with `gitignore: true` enumerates `.hal` files (matching at least
 * one character avoids the empty-pattern edge case), then we read +
 * parse each. Index is cached per-`cwd` via `protocol/indexer-cache`,
 * invalidated by writethrough on any `.hal` change.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { getOrCompute } from "../indexer-cache";
import { type HidlFile, parseHidl } from "./parser";

const HAL_EXTENSIONS: readonly string[] = [".hal"];

export interface HidlIndexEntry {
	/** Workspace-relative path with forward slashes. */
	file: string;
	parsed: HidlFile;
}

export interface HidlIndexDiagnostic {
	severity: "warning" | "error";
	file: string;
	message: string;
}

export interface HidlIndex {
	/** Versioned interface FQN (`pkg@v::Name`) → entry. Last write wins on collision. */
	byFqn: Map<string, HidlIndexEntry>;
	/** Short name (`IComposer`) → entries across versions/packages. */
	byShortName: Map<string, HidlIndexEntry[]>;
	entries: HidlIndexEntry[];
	diagnostics: HidlIndexDiagnostic[];
	stats: {
		filesScanned: number;
		interfaces: number;
	};
}

/**
 * Cache-backed entry point. Subsequent calls for the same `cwd` reuse
 * the parsed index until a `.hal` writethrough invalidates it.
 */
export async function getHidlIndex(cwd: string, signal: AbortSignal | undefined): Promise<HidlIndex> {
	return getOrCompute(cwd, "hidl", "interface-index", async () => {
		const value = await buildHidlIndex(cwd, signal);
		return { value, watchedExtensions: HAL_EXTENSIONS };
	});
}

async function buildHidlIndex(cwd: string, signal: AbortSignal | undefined): Promise<HidlIndex> {
	const index: HidlIndex = {
		byFqn: new Map(),
		byShortName: new Map(),
		entries: [],
		diagnostics: [],
		stats: { filesScanned: 0, interfaces: 0 },
	};

	const halFiles = await listHalFiles(cwd, signal);
	for (const rel of halFiles) {
		if (signal?.aborted) break;
		const abs = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
		let text: string;
		try {
			text = await fs.readFile(abs, "utf8");
		} catch (err) {
			index.diagnostics.push({
				severity: "warning",
				file: rel,
				message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
			});
			continue;
		}
		const parsed = parseHidl(text, rel);
		for (const d of parsed.diagnostics) {
			index.diagnostics.push({
				severity: d.severity,
				file: `${rel}:${d.line}`,
				message: d.message,
			});
		}
		const entry: HidlIndexEntry = { file: rel, parsed };
		index.entries.push(entry);
		index.stats.filesScanned++;
		for (const iface of parsed.interfaces) {
			index.byFqn.set(iface.fqn, entry);
			const bucket = index.byShortName.get(iface.name) ?? [];
			bucket.push(entry);
			index.byShortName.set(iface.name, bucket);
			index.stats.interfaces++;
		}
	}

	index.entries.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	return index;
}

async function listHalFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	try {
		await grep(
			{
				// `.` matches any char on at least one line — used as a cheap
				// "this file has any content" probe so the grepper enumerates
				// the file via FilesWithMatches mode.
				pattern: ".",
				path: cwd,
				glob: "*.hal",
				mode: GrepOutputMode.FilesWithMatches,
				gitignore: true,
				hidden: false,
				signal,
			},
			(err, match) => {
				if (err) return;
				if (match.path) seen.add(match.path);
			},
		);
	} catch {
		return [];
	}
	return Array.from(seen).sort();
}
