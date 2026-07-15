/**
 * Shared types for the clangd compile-database integration.
 *
 * Used by
 * `compdb.ts` (loader / TU enumeration) and `compdb-status.ts`
 * (gap-detection wrapper that embeds an AOSP version-aware rebuild
 * recipe via `aosp-detect`).
 */

import type { AospVersion } from "../aosp-detect";

/** A single `compile_commands.json` entry — only fields we actually consume. */
export interface CompileCommand {
	directory?: string;
	file: string;
	command?: string;
	arguments?: string[];
	output?: string;
}

/**
 * Loaded compile-database snapshot. `files` holds resolved-absolute
 * TU paths; the original entries are not retained because v1 callers
 * only ask "is this file covered?".
 */
export interface CompileCommandsIndex {
	/** Absolute path to the `compile_commands.json` we loaded. */
	path: string;
	files: Set<string>;
	/** mtime in ms — allows the cache layer to invalidate on file change. */
	mtimeMs: number;
}

/**
 * Result of `checkCompdbStatus`. The "ok" branch means clangd has the
 * file in its index. The two gap branches embed a version-aware
 * rebuild `recipe` so the user knows exactly what to run.
 */
export type CompdbStatus =
	| { status: "ok"; compdbPath: string }
	| {
			status: "file-not-covered";
			compdbPath: string;
			recipe: string;
			version: AospVersion;
	  }
	| {
			status: "compdb-missing";
			recipe: string;
			version: AospVersion;
	  };
