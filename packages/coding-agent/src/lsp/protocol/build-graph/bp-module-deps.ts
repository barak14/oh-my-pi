/**
 * Per-module body extractor for Android.bp dep + source fields.
 *
 * Generic `<prefix>_libs:` extraction captures any `\b(\w+)_libs:[`
 * opener via regex and tags each list by prefix. Future plugin fields
 * (`gradle_libs`, `nxp_libs`, …) require zero code change.
 *
 * Pure: string → typed deps. No I/O.
 */

import type { BpModuleDeps } from "./types";

interface RawModule {
	name: string;
	type: string;
	/** 1-based line of the module-type token. */
	line: number;
	/** Module body text, with comments stripped. */
	body: string;
}

/**
 * Extract `srcs`, every `<prefix>_libs:` array, and `defaults:` from a
 * single module body (the text between `{` and the matching `}`,
 * exclusive). Comments inside the body are stripped before extraction.
 */
export function extractBpModuleDeps(body: string): BpModuleDeps {
	const stripped = stripComments(body);
	return {
		srcs: extractListField(stripped, "srcs"),
		libs: extractLibsByPrefix(stripped),
		defaults: extractListField(stripped, "defaults"),
	};
}

/**
 * Convenience accessor: returns the array of module names listed under
 * `<kind>_libs:` (e.g. `static`, `shared`, `gradle`, `nxp`). Returns an
 * empty array when the prefix is absent — callers don't need to handle
 * the missing-key case.
 */
export function depsForKind(deps: BpModuleDeps, kind: string): string[] {
	return deps.libs.get(kind) ?? [];
}

/**
 * Walk an entire bp source string and return every module's body slice
 * paired with its `name` / `type` / `line`. Build-graph callers iterate
 * this and feed each `body` into `extractBpModuleDeps`.
 */
export function extractAllBpModuleBodies(source: string): RawModule[] {
	const out: RawModule[] = [];
	let i = 0;
	const n = source.length;
	while (i < n) {
		i = skipTriviaAt(source, i);
		if (i >= n) break;

		const identStart = i;
		while (i < n) {
			const ch = source[i];
			if (ch === undefined || !isIdentChar(ch)) break;
			i++;
		}
		if (i === identStart) {
			i++;
			continue;
		}
		const type = source.slice(identStart, i);
		const beforeBrace = i;
		const braceI = skipTriviaAt(source, i);
		if (source[braceI] !== "{") {
			i = beforeBrace + 1;
			continue;
		}

		const bodyStart = braceI + 1;
		const bodyEnd = matchingClose(source, braceI);
		if (bodyEnd < 0) break;
		const bodySlice = source.slice(bodyStart, bodyEnd);
		const stripped = stripComments(bodySlice);
		const name = extractStringField(stripped, "name") ?? "";
		const { line } = lineColAt(source, identStart);

		out.push({ name, type, line, body: bodySlice });
		i = bodyEnd + 1;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Field extractors
// ---------------------------------------------------------------------------

function extractStringField(body: string, key: string): string | null {
	const re = new RegExp(`\\b${escapeRe(key)}\\s*:\\s*"([^"]*)"`);
	const m = re.exec(body);
	return m ? (m[1] ?? null) : null;
}

function extractListField(body: string, key: string): string[] {
	const out = new Set<string>();
	const re = new RegExp(`\\b${escapeRe(key)}\\s*:\\s*\\[`, "g");
	let m: RegExpExecArray | null;
	while (true) {
		m = re.exec(body);
		if (m === null) break;
		const openIdx = m.index + m[0].length - 1;
		const closeIdx = matchingBracket(body, openIdx, "[", "]");
		if (closeIdx < 0) continue;
		const listBody = body.slice(openIdx + 1, closeIdx);
		for (const value of pullStringLiterals(listBody)) out.add(value);
		re.lastIndex = closeIdx + 1;
	}
	return [...out];
}

/**
 * Scan the body for every `<prefix>_libs:[` opener, key by
 * the prefix capture, and aggregate the bracket-collected string values.
 * Multiple `<prefix>_libs:` blocks under the same prefix (e.g. arch
 * overrides) merge into a single deduplicated list.
 */
function extractLibsByPrefix(body: string): Map<string, string[]> {
	const out = new Map<string, Set<string>>();
	const re = /\b(\w+)_libs\s*:\s*\[/g;
	let m: RegExpExecArray | null;
	while (true) {
		m = re.exec(body);
		if (m === null) break;
		const prefix = m[1] ?? "";
		const openIdx = m.index + m[0].length - 1;
		const closeIdx = matchingBracket(body, openIdx, "[", "]");
		if (closeIdx < 0) continue;
		const listBody = body.slice(openIdx + 1, closeIdx);
		const bucket = out.get(prefix) ?? new Set<string>();
		for (const v of pullStringLiterals(listBody)) bucket.add(v);
		out.set(prefix, bucket);
		re.lastIndex = closeIdx + 1;
	}
	const result = new Map<string, string[]>();
	for (const [k, set] of out) result.set(k, [...set]);
	return result;
}

function pullStringLiterals(s: string): string[] {
	const out: string[] = [];
	let i = 0;
	const n = s.length;
	while (i < n) {
		if (s[i] === '"') {
			let j = i + 1;
			let value = "";
			while (j < n && s[j] !== '"') {
				if (s[j] === "\\" && j + 1 < n) {
					value += s[j + 1] ?? "";
					j += 2;
					continue;
				}
				value += s[j] ?? "";
				j++;
			}
			if (s[j] === '"') {
				out.push(value);
				i = j + 1;
				continue;
			}
			break;
		}
		i++;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Bracket walkers + trivia + comment strip
// ---------------------------------------------------------------------------

function matchingClose(text: string, openBraceIdx: number): number {
	return matchingBracket(text, openBraceIdx, "{", "}");
}

function matchingBracket(text: string, openIdx: number, open: string, close: string): number {
	let depth = 0;
	let i = openIdx;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		if (ch === '"' || ch === "'") {
			i++;
			const quote = ch;
			while (i < n && text[i] !== quote) {
				if (text[i] === "\\") i += 2;
				else i++;
			}
			if (i < n) i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			while (i < n && text[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
			if (i < n) i += 2;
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

function skipTriviaAt(text: string, from: number): number {
	let i = from;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			while (i < n && text[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
			if (i < n) i += 2;
			continue;
		}
		break;
	}
	return i;
}

function isIdentChar(ch: string): boolean {
	return /[A-Za-z0-9_]/.test(ch);
}

/**
 * Replace comments with whitespace so byte offsets and line counts are
 * preserved. Strings pass through verbatim so list values containing
 * `//` or `/*` survive intact.
 */
function stripComments(text: string): string {
	let out = "";
	let i = 0;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		const next = text[i + 1];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			out += ch;
			i++;
			while (i < n && text[i] !== quote) {
				if (text[i] === "\\" && i + 1 < n) {
					out += `${text[i] ?? ""}${text[i + 1] ?? ""}`;
					i += 2;
					continue;
				}
				out += text[i] ?? "";
				i++;
			}
			if (i < n) {
				out += text[i] ?? "";
				i++;
			}
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < n && text[i] !== "\n") {
				out += " ";
				i++;
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			out += "  ";
			i += 2;
			while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
				out += text[i] === "\n" ? "\n" : " ";
				i++;
			}
			if (i < n) {
				out += "  ";
				i += 2;
			}
			continue;
		}
		out += ch ?? "";
		i++;
	}
	return out;
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lineColAt(text: string, offset: number): { line: number; col: number } {
	let line = 1;
	let col = 1;
	for (let i = 0; i < offset && i < text.length; i++) {
		if (text[i] === "\n") {
			line++;
			col = 1;
		} else {
			col++;
		}
	}
	return { line, col };
}
