/**
 * Regex-based parser for `settings.gradle` / `settings.gradle.kts`.
 *
 * Scope is intentionally narrow: extract `include(":<name>")` entries and
 * `project(":<name>").projectDir = file("<rel>")` overrides. Full Gradle
 * DSL evaluation is out of scope. Comment stripping preserves byte
 * offsets and line counts so reported diagnostics line up with the
 * original source. Tolerates both Groovy and Kotlin DSL syntax.
 */

import type { GradleDiagnostic } from "./types";

export interface ParsedInclude {
	name: string;
	line: number;
}

export interface ParsedSettings {
	includes: ParsedInclude[];
	/** Map: gradle module name (e.g. ":app") → relative project dir from settings root. */
	projectDirOverrides: Map<string, string>;
	diagnostics: GradleDiagnostic[];
}

const INCLUDE_TOKEN = /\binclude(?![A-Za-z0-9_])/g;
const STRING_LITERAL = /(['"])(:[^'"\n]*)\1/g;
const PROJECT_DIR_OVERRIDE =
	/\bproject\s*\(\s*(['"])(:[^'"\n]+)\1\s*\)\s*\.\s*projectDir\s*=\s*file\s*\(\s*(['"])([^'"\n]+)\3\s*\)/g;

export function parseGradleSettings(text: string, file: string): ParsedSettings {
	const stripped = stripComments(text);
	const includes: ParsedInclude[] = [];
	const projectDirOverrides = new Map<string, string>();
	const diagnostics: GradleDiagnostic[] = [];

	INCLUDE_TOKEN.lastIndex = 0;
	for (let m = INCLUDE_TOKEN.exec(stripped); m !== null; m = INCLUDE_TOKEN.exec(stripped)) {
		const start = m.index + m[0].length;
		const lineEnd = findLineEnd(stripped, start);
		const segment = stripped.slice(start, lineEnd);
		const line = lineAt(stripped, m.index);

		const names = extractNamesFromSegment(segment);
		if (names.length === 0) {
			diagnostics.push({
				severity: "warn",
				file,
				line,
				message: "include() with no parseable name; ignored.",
			});
			continue;
		}
		for (const name of names) includes.push({ name, line });
	}

	PROJECT_DIR_OVERRIDE.lastIndex = 0;
	for (let pm = PROJECT_DIR_OVERRIDE.exec(stripped); pm !== null; pm = PROJECT_DIR_OVERRIDE.exec(stripped)) {
		projectDirOverrides.set(pm[2], pm[4]);
	}

	return { includes, projectDirOverrides, diagnostics };
}

function extractNamesFromSegment(segment: string): string[] {
	const names: string[] = [];
	STRING_LITERAL.lastIndex = 0;
	for (let m = STRING_LITERAL.exec(segment); m !== null; m = STRING_LITERAL.exec(segment)) {
		const name = m[2];
		// Reject empty `:` and obvious junk; `:foo`, `:foo:bar` allowed.
		if (name === ":" || /[^A-Za-z0-9_:.-]/.test(name)) continue;
		names.push(name);
	}
	return names;
}

function findLineEnd(text: string, from: number): number {
	const idx = text.indexOf("\n", from);
	return idx < 0 ? text.length : idx;
}

function lineAt(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < text.length; i++) {
		if (text.charCodeAt(i) === 10) line++;
	}
	return line;
}

/**
 * Replace `//` line comments and `/* ... *\/` block comments with
 * whitespace, preserving byte offsets and newline characters so line
 * numbers stay accurate. Strings pass through verbatim.
 */
function stripComments(text: string): string {
	const out: string[] = [];
	let i = 0;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		const next = text[i + 1];
		if (ch === "/" && next === "/") {
			while (i < n && text[i] !== "\n") {
				out.push(" ");
				i++;
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			out.push("  ");
			i += 2;
			while (i < n) {
				if (text[i] === "*" && text[i + 1] === "/") {
					out.push("  ");
					i += 2;
					break;
				}
				out.push(text[i] === "\n" ? "\n" : " ");
				i++;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const quote = ch;
			out.push(ch);
			i++;
			while (i < n && text[i] !== quote) {
				if (text[i] === "\\" && i + 1 < n) {
					out.push(text[i]);
					out.push(text[i + 1]);
					i += 2;
					continue;
				}
				if (text[i] === "\n") break;
				out.push(text[i]);
				i++;
			}
			if (i < n && text[i] === quote) {
				out.push(quote);
				i++;
			}
			continue;
		}
		out.push(ch);
		i++;
	}
	return out.join("");
}
