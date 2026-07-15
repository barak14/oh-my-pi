/**
 * AOSP version detection + version-aware compdb recipe selection.
 *
 * AIDL / HIDL tools delegate to clangd / jdtls, which need the AOSP tree's
 * generated stubs in their index. Getting those generated requires a
 * `compile_commands.json`, and the recipe for generating one differs by
 * AOSP version:
 *
 *   - Android 10+ (API ≥ 29): `m nothing && make SOONG_GEN_COMPDB=1`
 *   - Android 9 (Pie, API 28) and earlier: ninja-based fallback
 *
 * `SOONG_GEN_COMPDB` landed in Soong around Android 10. Older trees need
 * `ninja -t compdb` against the combined ninja file, or a third-party
 * wrapper like `bear`.
 */

import * as fs from "node:fs/promises";
import { join } from "node:path";

export interface AospVersion {
	/** Android platform SDK / API level (e.g. 28 = Pie, 29 = Q, 30 = R). */
	apiLevel: number | null;
	/** Major Android version (9, 10, 11, …) derived from apiLevel. */
	major: number | null;
	/** Raw content parsed from version_defaults.mk, for debug surfaces. */
	raw: string | null;
	/** True when `SOONG_GEN_COMPDB=1` is supported (Android 10+, API ≥ 29). */
	supportsSoongGenCompdb: boolean;
	/** Absolute path to the version_defaults.mk we parsed, for debug. */
	sourcePath: string | null;
}

const UNKNOWN: AospVersion = {
	apiLevel: null,
	major: null,
	raw: null,
	supportsSoongGenCompdb: false,
	sourcePath: null,
};

export async function detectAospVersion(workspaceRoot: string): Promise<AospVersion> {
	// version_defaults.mk has moved between build/core/ and build/make/core/
	// across AOSP versions; on modern trees one is a symlink to the other.
	// Check both — build/make/core wins when both exist (matches modern AOSP).
	const candidates = [
		join(workspaceRoot, "build", "make", "core", "version_defaults.mk"),
		join(workspaceRoot, "build", "core", "version_defaults.mk"),
	];

	for (const path of candidates) {
		let content: string;
		try {
			content = await fs.readFile(path, "utf8");
		} catch {
			// File not readable — try next candidate.
			continue;
		}
		const apiLevel = parseApiLevel(content);
		if (apiLevel === null) continue;
		return {
			apiLevel,
			major: apiLevelToMajor(apiLevel),
			raw: String(apiLevel),
			supportsSoongGenCompdb: apiLevel >= 29,
			sourcePath: path,
		};
	}

	return UNKNOWN;
}

function parseApiLevel(content: string): number | null {
	// `PLATFORM_SDK_VERSION := 28` (with possible leading whitespace on some
	// branches). Match the first assignment, ignoring comments.
	for (const line of content.split("\n")) {
		const stripped = line.replace(/#.*$/, "").trim();
		const m = stripped.match(/^PLATFORM_SDK_VERSION\s*:=\s*(\d+)\b/);
		if (m) return Number.parseInt(m[1], 10);
	}
	return null;
}

/** Convert an API level to the user-facing major Android version number. */
export function apiLevelToMajor(api: number): number | null {
	if (api >= 35) return 15;
	if (api === 34) return 14;
	if (api === 33) return 13;
	if (api === 32 || api === 31) return 12;
	if (api === 30) return 11;
	if (api === 29) return 10;
	if (api === 28) return 9;
	if (api === 27 || api === 26) return 8;
	if (api === 25 || api === 24) return 7;
	if (api === 23) return 6;
	if (api === 22 || api === 21) return 5;
	return null;
}

/**
 * Return a multi-line shell recipe the user can run from their AOSP root to
 * produce `compile_commands.json` for this tree. Version-aware so we don't
 * send Pie users to a flag that doesn't exist until Android 10.
 */
export function compdbRecipeForVersion(v: AospVersion): string {
	const lines: string[] = [];

	if (v.supportsSoongGenCompdb) {
		lines.push(`# Android ${v.major ?? "10+"} (API ${v.apiLevel}) — SOONG_GEN_COMPDB is supported.`);
		lines.push(`cd <aosp-root>`);
		lines.push(`source build/envsetup.sh && lunch <your-target>`);
		lines.push(`m nothing && make SOONG_GEN_COMPDB=1`);
		lines.push(`# Output: out/development/ide/compile_commands.json (move / symlink as needed).`);
		return lines.join("\n");
	}

	if (v.apiLevel !== null && v.apiLevel < 29) {
		// Pie / Oreo / earlier — ninja-based fallback.
		// Structure mirrors AOSP's `showcommands` bash helper: use the prebuilt
		// ninja Soong ships with (not system ninja), the combined ninja file
		// named after TARGET_PRODUCT, and ${OUT_DIR:-out} to respect overrides.
		lines.push(
			`# Android ${v.major ?? v.apiLevel} (API ${v.apiLevel}) — SOONG_GEN_COMPDB not available pre-Android 10.`,
		);
		lines.push(`cd <aosp-root>`);
		lines.push(`source build/envsetup.sh && lunch <your-target>`);
		lines.push(`m nothing   # populate \${OUT_DIR:-out}/ and the combined ninja file`);
		lines.push(``);
		lines.push(`# Generate compile_commands.json using AOSP's prebuilt ninja.`);
		lines.push(`# Soong namespaces its compile rules as 'g.cc.cc' / 'g.cc.ccNoDeps' —`);
		lines.push(`# the bare 'cc'/'cxx' names in upstream ninja docs do not exist here.`);
		lines.push(`prebuilts/build-tools/linux-x86/bin/ninja \\`);
		lines.push(`  -f \${OUT_DIR:-out}/combined-\${TARGET_PRODUCT}.ninja \\`);
		lines.push(`  -t compdb g.cc.cc g.cc.ccNoDeps > compile_commands.json`);
		lines.push(``);
		lines.push(`# Or as a .bashrc helper (parallels AOSP's showcommands):`);
		lines.push(`# function showcompdb() {`);
		lines.push(`#     local T=$(gettop)`);
		lines.push(`#     [[ -z "$TARGET_PRODUCT" ]] && { >&2 echo "TARGET_PRODUCT not set. Run lunch."; return; }`);
		lines.push(`#     [[ -z "$OUT_DIR" ]] && OUT_DIR=out`);
		lines.push(`#     (cd $T && prebuilts/build-tools/linux-x86/bin/ninja \\\\`);
		lines.push(`#         -f $OUT_DIR/combined-\${TARGET_PRODUCT}.ninja \\\\`);
		lines.push(`#         -t compdb g.cc.cc g.cc.ccNoDeps > compile_commands.json)`);
		lines.push(`# }`);
		lines.push(``);
		lines.push(`# Alternative (slower, version-agnostic): bear -- m <module>`);
		return lines.join("\n");
	}

	// Unknown version — show both recipes with a disclaimer.
	lines.push(`# AOSP version could not be detected from build/[make/]core/version_defaults.mk.`);
	lines.push(`# Try one of the following, depending on your tree:`);
	lines.push(``);
	lines.push(`# --- Android 10+ (API ≥ 29) ---`);
	lines.push(`m nothing && make SOONG_GEN_COMPDB=1`);
	lines.push(``);
	lines.push(`# --- Android 9 (Pie) or earlier ---`);
	lines.push(`m nothing`);
	lines.push(`ninja -f out/combined-<target>.ninja -t compdb g.cc.cc g.cc.ccNoDeps > compile_commands.json`);
	return lines.join("\n");
}
