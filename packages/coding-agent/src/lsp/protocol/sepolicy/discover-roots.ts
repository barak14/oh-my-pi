/**
 * Sepolicy-root discovery for AOSP trees.
 *
 * The audit-analysis tool calls this to turn a single AOSP root path into
 * the concrete list of sepolicy directories the indexer should scan:
 *
 *   - `${aospRoot}/system/sepolicy`            — canonical core policy.
 *     Pointing at the parent picks up `public/`, `private/`, `vendor/`
 *     etc. via the indexer's recursive walk.
 *   - `${aospRoot}/device/<vendor>/<product>/sepolicy` — per-product
 *     overlays. Two glob levels: vendor name, then product name. Deeper
 *     Qualcomm-style forks are not discovered automatically.
 *   - `${aospRoot}/vendor/<vendor>/sepolicy`   — single-level vendor
 *     overlays (some trees host out-of-tree HAL policy here).
 *
 * Discovery is filesystem-driven, not config-driven: a directory only
 * appears in the result if it actually exists on disk. Missing dirs are
 * silently skipped — AOSP forks omit pieces routinely (no
 * `device/<vendor>/`, no `vendor/`), and discovery shouldn't fail those.
 *
 * Non-recursive: we don't descend into the discovered sepolicy dirs
 * here. The indexer's walker handles that. We answer "what roots to
 * walk", not "what files are inside".
 */

import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

/**
 * Locate sepolicy directories under an AOSP root.
 *
 * Returns absolute paths. Order is stable: canonical `system/sepolicy`
 * first, then `device/*\/*\/sepolicy` in alphabetic order, then
 * `vendor/*\/sepolicy` in alphabetic order.
 *
 * Returns `[]` (no throw) when:
 *   - `aospRoot` doesn't exist on disk
 *   - `aospRoot` exists but contains none of the expected sepolicy dirs
 *
 * Symbolic links are followed; the caller is responsible for ensuring
 * the AOSP root they pass isn't a hostile path.
 */
export async function discoverSepolicyRoots(aospRoot: string): Promise<string[]> {
	if (!(await isDirectory(aospRoot))) return [];

	const roots: string[] = [];

	const systemSepolicy = path.join(aospRoot, "system", "sepolicy");
	if (await isDirectory(systemSepolicy)) roots.push(systemSepolicy);

	const deviceDir = path.join(aospRoot, "device");
	for (const vendorEntry of await listSubdirs(deviceDir)) {
		const productDir = path.join(deviceDir, vendorEntry);
		for (const productEntry of await listSubdirs(productDir)) {
			const candidate = path.join(productDir, productEntry, "sepolicy");
			if (await isDirectory(candidate)) roots.push(candidate);
		}
	}

	const vendorDir = path.join(aospRoot, "vendor");
	for (const vendorEntry of await listSubdirs(vendorDir)) {
		const candidate = path.join(vendorDir, vendorEntry, "sepolicy");
		if (await isDirectory(candidate)) roots.push(candidate);
	}

	return roots;
}

/**
 * `true` when `p` exists and is a directory. Any error (ENOENT, EACCES,
 * "regular file") collapses to `false` — caller wants a boolean, not a
 * stack trace, and missing dirs are the common case.
 */
async function isDirectory(p: string): Promise<boolean> {
	try {
		const stat = await fs.stat(p);
		return stat.isDirectory();
	} catch {
		return false;
	}
}

/**
 * List the immediate subdirectory names under `dir`, sorted
 * alphabetically. Returns `[]` when `dir` is missing or unreadable.
 * Files and symlinks-to-non-directories are filtered out so the caller
 * can treat the result as "names that might contain a `sepolicy/` child".
 */
async function listSubdirs(dir: string): Promise<string[]> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries) {
		if (entry.isDirectory()) {
			out.push(entry.name);
		} else if (entry.isSymbolicLink()) {
			const target = path.join(dir, entry.name);
			if (await isDirectory(target)) out.push(entry.name);
		}
	}
	out.sort();
	return out;
}
