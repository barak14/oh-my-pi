/**
 * Gradle `dependencies { ... }` regex parser.
 *
 * A real Gradle DSL evaluator is out of scope. We strip line + block
 * comments, locate every top-level
 * `dependencies { ... }` block, and pull out `<configuration>` calls in
 * one of two coordinate forms:
 *   - String form:  `implementation "g:a:v"`  /  `implementation 'g:a:v'`
 *   - Map form:     `implementation(group: "g", name: "a", version: "v")`
 *
 * Tolerates both Groovy (`build.gradle`) and Kotlin DSL
 * (`build.gradle.kts`) syntax — the recognised configurations and
 * coordinate forms are the same in both. Lines that match a
 * configuration token but neither coordinate form surface a `warn`
 * diagnostic and are skipped (e.g. `project(":foo")` references,
 * unresolved `$kotlinVersion` interpolations).
 */

import type { DeclaredDependency, MavenCoord, MavenDiagnostic } from "./types";

/** Configurations we recognize. Everything else is ignored. */
const CONFIGURATIONS: ReadonlySet<string> = new Set([
	"implementation",
	"api",
	"compileOnly",
	"runtimeOnly",
	"testImplementation",
	"testRuntimeOnly",
	"testCompileOnly",
	"androidTestImplementation",
	"androidTestRuntimeOnly",
	"androidTestCompileOnly",
	"kapt",
	"ksp",
	"annotationProcessor",
	"debugImplementation",
	"releaseImplementation",
]);

const CONFIG_PATTERN = `(?:${[...CONFIGURATIONS].join("|")})`;

export interface ParseResult {
	deps: DeclaredDependency[];
	diagnostics: MavenDiagnostic[];
}

export function parseGradleDependencies(text: string, file: string): ParseResult {
	const stripped = stripComments(text);
	const blocks = findDependenciesBlocks(stripped);
	const deps: DeclaredDependency[] = [];
	const diagnostics: MavenDiagnostic[] = [];

	for (const block of blocks) {
		scanBlock(stripped, block.start, block.end, file, deps, diagnostics);
	}

	return { deps, diagnostics };
}

interface Block {
	start: number;
	end: number;
}

/**
 * Find every top-level `dependencies { ... }` block. Nested matches are
 * ignored — Gradle's `dependencies` lives at top level (or inside
 * `subprojects { ... }` / similar wrappers), but we still anchor on the
 * literal token so detection works in either context.
 */
function findDependenciesBlocks(src: string): Block[] {
	const out: Block[] = [];
	const re = /\bdependencies\s*\{/g;
	for (let m = re.exec(src); m !== null; m = re.exec(src)) {
		const openIdx = m.index + m[0].length - 1;
		const closeIdx = matchingBrace(src, openIdx);
		if (closeIdx < 0) continue;
		out.push({ start: openIdx + 1, end: closeIdx });
		re.lastIndex = closeIdx + 1;
	}
	return out;
}

/** Walk a block and append every recognised dep. */
function scanBlock(
	src: string,
	start: number,
	end: number,
	file: string,
	deps: DeclaredDependency[],
	diagnostics: MavenDiagnostic[],
): void {
	const tokenRe = new RegExp(`\\b(${CONFIG_PATTERN})\\b`, "g");
	tokenRe.lastIndex = start;
	for (let m = tokenRe.exec(src); m !== null; m = tokenRe.exec(src)) {
		if (m.index >= end) break;
		const configuration = m[1];
		if (configuration === undefined) continue;

		// Look at what follows the configuration token (whitespace tolerated).
		let cursor = m.index + configuration.length;
		while (cursor < end && /\s/.test(src[cursor] ?? "")) cursor++;
		const next = src[cursor];

		const line = lineOf(src, m.index);
		if (next === '"' || next === "'") {
			const litEnd = scanStringLiteral(src, cursor, end);
			if (litEnd < 0) {
				diagnostics.push({
					severity: "warn",
					file,
					line,
					message: `unterminated string in ${configuration} declaration`,
				});
				continue;
			}
			const literal = src.slice(cursor + 1, litEnd);
			const parsed = parseGavString(literal);
			if (!parsed) {
				diagnostics.push({
					severity: "warn",
					file,
					line,
					message: `unparseable Maven coordinate "${literal}"`,
				});
				continue;
			}
			deps.push({ coord: parsed, configuration, file, line });
			tokenRe.lastIndex = litEnd + 1;
			continue;
		}

		if (next === "(") {
			const closeIdx = matchingParen(src, cursor);
			if (closeIdx < 0 || closeIdx > end) {
				diagnostics.push({
					severity: "warn",
					file,
					line,
					message: `unterminated argument list in ${configuration} declaration`,
				});
				continue;
			}
			const argList = src.slice(cursor + 1, closeIdx);

			// Map form takes priority — distinguishable by `group:` /
			// `name:` keywords. Otherwise fall back to a string-form
			// argument.
			if (/\bgroup\s*[:=]/.test(argList) || /\bname\s*[:=]/.test(argList)) {
				const coord = parseMapForm(argList);
				if (!coord) {
					diagnostics.push({
						severity: "warn",
						file,
						line,
						message: `incomplete map-form coordinate in ${configuration}`,
					});
				} else {
					deps.push({ coord, configuration, file, line });
				}
			} else {
				const stringArg = firstStringLiteral(argList);
				if (stringArg === null) {
					diagnostics.push({
						severity: "warn",
						file,
						line,
						message: `${configuration} call has no recognisable coordinate`,
					});
				} else if (containsInterpolation(stringArg)) {
					diagnostics.push({
						severity: "warn",
						file,
						line,
						message: `unresolved variable in coordinate "${stringArg}"`,
					});
				} else {
					const parsed = parseGavString(stringArg);
					if (!parsed) {
						diagnostics.push({
							severity: "warn",
							file,
							line,
							message: `unparseable Maven coordinate "${stringArg}"`,
						});
					} else {
						deps.push({ coord: parsed, configuration, file, line });
					}
				}
			}
			tokenRe.lastIndex = closeIdx + 1;
		}

		// Anything else (project(":foo"), files(...), variable refs, etc.) — skip silently.
	}
}

/** Parse `g:a` or `g:a:v` / `g:a:v:classifier` (we keep g, a, v only). */
function parseGavString(s: string): MavenCoord | null {
	if (containsInterpolation(s)) return null;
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

function containsInterpolation(s: string): boolean {
	// Groovy `${var}` / `$var` and Kotlin `${var}` / `$var`.
	return /\$\{?\w/.test(s);
}

function parseMapForm(args: string): MavenCoord | null {
	const group = pickMapValue(args, "group");
	const artifact = pickMapValue(args, "name");
	const version = pickMapValue(args, "version");
	if (!group || !artifact) return null;
	return { group, artifact, version: version ?? null };
}

function pickMapValue(args: string, key: string): string | null {
	const re = new RegExp(`\\b${key}\\s*[:=]\\s*(["'])((?:\\\\.|(?!\\1).)*)\\1`);
	const m = re.exec(args);
	if (!m) return null;
	const raw = m[2] ?? "";
	if (containsInterpolation(raw)) return null;
	return raw;
}

function firstStringLiteral(s: string): string | null {
	const re = /(["'])((?:\\.|(?!\1).)*)\1/;
	const m = re.exec(s);
	if (!m) return null;
	return m[2] ?? null;
}

function scanStringLiteral(src: string, openIdx: number, limit: number): number {
	const quote = src[openIdx];
	if (quote !== '"' && quote !== "'") return -1;
	let i = openIdx + 1;
	while (i < limit) {
		const ch = src[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === quote) return i;
		i++;
	}
	return -1;
}

function matchingBrace(src: string, openIdx: number): number {
	return matchingPair(src, openIdx, "{", "}");
}

function matchingParen(src: string, openIdx: number): number {
	return matchingPair(src, openIdx, "(", ")");
}

function matchingPair(src: string, openIdx: number, open: string, close: string): number {
	if (src[openIdx] !== open) return -1;
	let depth = 0;
	let i = openIdx;
	const n = src.length;
	while (i < n) {
		const ch = src[i];
		if (ch === '"' || ch === "'") {
			const end = scanStringLiteral(src, i, n);
			if (end < 0) return -1;
			i = end + 1;
			continue;
		}
		if (ch === open) depth++;
		else if (ch === close) {
			depth--;
			if (depth === 0) return i;
		}
		i++;
	}
	return -1;
}

/**
 * Replace comments with spaces of equal length so byte offsets and
 * line counts are preserved. Strings pass through verbatim.
 */
function stripComments(src: string): string {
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
		if (ch === '"' || ch === "'") {
			const end = scanStringLiteral(src, i, n);
			if (end < 0) {
				out.push(src.slice(i));
				return out.join("");
			}
			out.push(src.slice(i, end + 1));
			i = end + 1;
			continue;
		}
		out.push(ch ?? "");
		i++;
	}
	return out.join("");
}

function lineOf(src: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < src.length; i++) {
		if (src[i] === "\n") line++;
	}
	return line;
}
