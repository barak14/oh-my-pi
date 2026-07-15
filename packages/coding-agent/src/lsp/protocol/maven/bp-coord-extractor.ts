/**
 * Extract the emitted Maven coordinate from a `gradle_android_library`
 * bp module body.
 *
 * Recognises three field shapes (priority order):
 *   1. `gradle_maven_coord: "g:a:v"`
 *   2. Split form: `gradle_group: "g"` + `gradle_artifact: "a"` +
 *      `gradle_version: "v"` (any of group/artifact required, version
 *      optional)
 *   3. Fallback: synthesise a coord from the bp module's name with no
 *      group/version set. A `warn` diagnostic is emitted so the bridge
 *      can surface "this library's coord is unresolved".
 *
 * Input is the parsed bp module body slice (the text between the
 * module's `{` and matching `}`) — the bp parser doesn't keep field
 * data, so callers thread it in via `extractAllBpModuleBodies` from the
 * build-graph layer.
 */

import type { MavenCoord, MavenDiagnostic } from "./types";

/**
 * Subset of bp-module shape we need: the module name (for fallback
 * + diagnostics) plus the body slice to scan.
 */
export interface BpModuleBody {
	name: string;
	/** Raw body slice between `{` and `}` (exclusive) — comments may still be present. */
	body: string;
	/** Source bp file path, used for diagnostic attribution. */
	file: string;
	/** 1-based line of the bp module's type token (for diagnostic attribution). */
	line: number;
}

export interface ExtractResult {
	coord: MavenCoord | null;
	diagnostics: MavenDiagnostic[];
}

export function extractEmittedCoord(module: BpModuleBody): ExtractResult {
	const stripped = stripBodyComments(module.body);
	const explicit = readStringField(stripped, "gradle_maven_coord");
	if (explicit !== null) {
		const parsed = parseGavString(explicit);
		if (parsed) return { coord: parsed, diagnostics: [] };
		return {
			coord: null,
			diagnostics: [
				{
					severity: "warn",
					file: module.file,
					line: module.line,
					message: `gradle_maven_coord on ${module.name} is malformed: "${explicit}"`,
				},
			],
		};
	}

	const group = readStringField(stripped, "gradle_group");
	const artifact = readStringField(stripped, "gradle_artifact");
	const version = readStringField(stripped, "gradle_version");
	if (group !== null && artifact !== null) {
		return {
			coord: { group, artifact, version: version },
			diagnostics: [],
		};
	}

	if (group !== null || artifact !== null || version !== null) {
		// Partial split form — surface a hard error rather than a silent
		// fallback, since the user clearly intended to declare one.
		return {
			coord: null,
			diagnostics: [
				{
					severity: "error",
					file: module.file,
					line: module.line,
					message: `${module.name} has partial gradle_group/gradle_artifact/gradle_version — both group and artifact required`,
				},
			],
		};
	}

	// Last-resort fallback: the bp module name itself. Surfaces as a
	// best-effort coord with no group/version so downstream consumers
	// can still match against `gradle_libs.<name>` references.
	if (module.name === "") {
		return {
			coord: null,
			diagnostics: [
				{
					severity: "error",
					file: module.file,
					line: module.line,
					message: "anonymous gradle_android_library has no name to fall back on",
				},
			],
		};
	}
	return {
		coord: { group: "", artifact: module.name, version: null },
		diagnostics: [
			{
				severity: "warn",
				file: module.file,
				line: module.line,
				message: `${module.name} has no gradle_maven_coord; falling back to module-name match`,
			},
		],
	};
}

/** Inline string-field reader: `key: "value"`. Quotes required. */
function readStringField(body: string, key: string): string | null {
	const re = new RegExp(`\\b${escapeRe(key)}\\s*:\\s*"([^"]*)"`);
	const m = re.exec(body);
	if (!m) return null;
	return m[1] ?? null;
}

function parseGavString(s: string): MavenCoord | null {
	const parts = s.split(":");
	if (parts.length < 2) return null;
	const group = parts[0]?.trim() ?? "";
	const artifact = parts[1]?.trim() ?? "";
	if (!group || !artifact) return null;
	const version = parts[2]?.trim();
	return {
		group,
		artifact,
		version: version && version.length > 0 ? version : null,
	};
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace `//` and `/* ... *\/` comments with spaces (preserving
 * offsets) so field readers don't accidentally pick up commented-out
 * declarations. String literals pass through verbatim.
 */
function stripBodyComments(src: string): string {
	const out: string[] = [];
	let i = 0;
	const n = src.length;
	while (i < n) {
		const ch = src[i];
		const next = src[i + 1];
		if (ch === "/" && next === "/") {
			while (i < n && src[i] !== "\n") {
				out.push(" ");
				i++;
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			out.push("  ");
			i += 2;
			while (i < n) {
				if (src[i] === "*" && src[i + 1] === "/") {
					out.push("  ");
					i += 2;
					break;
				}
				out.push(src[i] === "\n" ? "\n" : " ");
				i++;
			}
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			while (j < n) {
				if (src[j] === "\\") {
					j += 2;
					continue;
				}
				if (src[j] === '"') break;
				j++;
			}
			out.push(src.slice(i, Math.min(j + 1, n)));
			i = j + 1;
			continue;
		}
		out.push(ch ?? "");
		i++;
	}
	return out.join("");
}
