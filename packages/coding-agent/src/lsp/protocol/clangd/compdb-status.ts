/**
 * Compdb gap-detection wrapper.
 *
 * The `lsp workspace-symbol` fall-through calls this when
 * a query against an AOSP-shaped tree returns no hits and the file is
 * C/C++. We answer: "covered (clangd should know)", "compdb missing"
 * (no DB at all), or "file not covered" (DB exists but doesn't list
 * this TU). Both gap branches embed an AOSP version-aware rebuild
 * recipe via `aosp-detect`.
 */

import * as path from "node:path";
import { compdbRecipeForVersion, detectAospVersion } from "../aosp-detect";
import { findCompileCommandsPath, loadCompileCommandsIndex } from "./compdb";
import type { CompdbStatus } from "./types";

/**
 * Diagnose the compdb's coverage of `file`. Header files are not
 * compiled directly; if the absolute `file` doesn't match a TU we
 * still call the result `file-not-covered` — clangd's index would only
 * pick up symbols from that header via an including TU.
 */
export async function checkCompdbStatus(workspaceRoot: string, file: string): Promise<CompdbStatus> {
	const compdbPath = await findCompileCommandsPath(workspaceRoot);
	if (compdbPath === null) {
		const version = await detectAospVersion(workspaceRoot);
		return {
			status: "compdb-missing",
			recipe: compdbRecipeForVersion(version),
			version,
		};
	}

	const index = await loadCompileCommandsIndex(compdbPath);
	const abs = path.isAbsolute(file) ? file : path.resolve(workspaceRoot, file);
	if (index?.files.has(abs)) {
		return { status: "ok", compdbPath };
	}

	const version = await detectAospVersion(workspaceRoot);
	return {
		status: "file-not-covered",
		compdbPath,
		recipe: compdbRecipeForVersion(version),
		version,
	};
}
