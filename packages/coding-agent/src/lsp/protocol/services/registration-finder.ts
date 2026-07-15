/**
 * Find Binder service-registration call sites in C++ source.
 *
 * Five shapes recognised (each is real on Android Pie+):
 *
 *   1. `sm->addService(String16("media.player"), …)`              — literal name
 *   2. `sm->addService(String16(SurfaceFlinger::getServiceName()), …)`
 *                                                                  — name from method
 *   3. `sm->addService(String16(GpuService::SERVICE_NAME), …)`     — name from constant
 *   4. `BinderService<MyService>::publish()` /
 *      `BinderService<MyService>::publishAndJoinThreadPool()`      — template publish
 *   5. `composer->registerAsService("default")`                    — HIDL-style
 *
 * Pure function: string → typed sites. No I/O. `file` is supplied for
 * caller-side downstream attribution (the finder itself does not embed it
 * in the result; the resolver layer enriches with workspace-relative path).
 */

import type { RegistrationFinderResult, RegistrationKind, RegistrationSite } from "./types";

/** Strip `//` and `/* … *\/` comments, replacing with spaces so byte offsets stay aligned. */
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
		} else if (ch === "/" && next === "*") {
			out.push(" ", " ");
			i += 2;
			while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
				out.push(text[i] === "\n" ? "\n" : " ");
				i++;
			}
			if (i < n) {
				out.push(" ", " ");
				i += 2;
			}
		} else if (ch === '"' || ch === "'") {
			const quote = ch;
			out.push(ch);
			i++;
			while (i < n && text[i] !== quote) {
				if (text[i] === "\\" && i + 1 < n) {
					const a = text[i];
					const b = text[i + 1];
					if (a !== undefined && b !== undefined) {
						out.push(a, b);
					}
					i += 2;
					continue;
				}
				const c = text[i];
				if (c !== undefined) out.push(c);
				i++;
			}
			if (i < n) {
				const c = text[i];
				if (c !== undefined) out.push(c);
				i++;
			}
		} else {
			if (ch !== undefined) out.push(ch);
			i++;
		}
	}
	return out.join("");
}

/** Compute 1-based line/col for a 0-based offset. */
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

/**
 * Walk from `(` until the matching `)`, respecting nested parens and quoted
 * strings. Returns the index *after* the closing paren or -1 if unterminated.
 */
function endOfCall(text: string, openParenIdx: number): number {
	let depth = 0;
	let i = openParenIdx;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			i++;
			while (i < n && text[i] !== quote) {
				if (text[i] === "\\") i += 2;
				else i++;
			}
			if (i < n) i++;
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) return i + 1;
		}
		i++;
	}
	return -1;
}

function findAddServiceSites(stripped: string): RegistrationSite[] {
	const sites: RegistrationSite[] = [];
	const re = /\baddService\s*\(\s*String16\s*\(\s*/g;
	let match: RegExpExecArray | null = re.exec(stripped);
	while (match !== null) {
		const startIdx = match.index;
		const openParen = stripped.indexOf("(", startIdx + "addService".length - 1);
		if (openParen < 0) {
			match = re.exec(stripped);
			continue;
		}
		const callEnd = endOfCall(stripped, openParen);
		if (callEnd < 0) {
			match = re.exec(stripped);
			continue;
		}

		const exprStart = re.lastIndex;
		const string16Close = endOfCall(stripped, exprStart - 1);
		if (string16Close < 0) {
			match = re.exec(stripped);
			continue;
		}
		const expression = stripped.slice(exprStart, string16Close - 1).trim();
		if (expression.length === 0) {
			match = re.exec(stripped);
			continue;
		}

		const { line, col } = lineColAt(stripped, startIdx);
		const raw = stripped.slice(startIdx, callEnd);

		let kind: RegistrationKind = "addService.method";
		let name: string | null = null;
		if (/^"([^"]*)"$/.test(expression)) {
			kind = "addService.literal";
			name = expression.slice(1, -1);
		} else if (/\(\s*\)\s*$/.test(expression)) {
			kind = "addService.method";
		} else if (/^[A-Za-z_][\w:]*$/.test(expression)) {
			kind = "addService.constant";
		}

		sites.push({ kind, name, expression, line, col, raw });
		re.lastIndex = callEnd;
		match = re.exec(stripped);
	}
	return sites;
}

function findBinderServicePublishSites(stripped: string): RegistrationSite[] {
	const sites: RegistrationSite[] = [];
	const re = /\bBinderService\s*<\s*([^>]+?)\s*>\s*::\s*publish(?:AndJoinThreadPool)?\s*\(/g;
	let match: RegExpExecArray | null = re.exec(stripped);
	while (match !== null) {
		const startIdx = match.index;
		const expression = (match[1] ?? "").trim();
		const openParen = stripped.lastIndexOf("(", re.lastIndex - 1);
		const callEnd = openParen >= 0 ? endOfCall(stripped, openParen) : -1;
		if (callEnd < 0) {
			match = re.exec(stripped);
			continue;
		}
		const { line, col } = lineColAt(stripped, startIdx);
		sites.push({
			kind: "BinderService.publish",
			name: null,
			expression,
			line,
			col,
			raw: stripped.slice(startIdx, callEnd),
		});
		re.lastIndex = callEnd;
		match = re.exec(stripped);
	}
	return sites;
}

function findRegisterAsServiceSites(stripped: string): RegistrationSite[] {
	const sites: RegistrationSite[] = [];
	const re = /\bregisterAsService\s*\(\s*("([^"]*)")?\s*\)/g;
	let match: RegExpExecArray | null = re.exec(stripped);
	while (match !== null) {
		const startIdx = match.index;
		const literal = match[2];
		const expression = match[1] ?? "";
		const { line, col } = lineColAt(stripped, startIdx);
		sites.push({
			kind: "registerAsService",
			name: literal ?? null,
			expression: expression || '""',
			line,
			col,
			raw: stripped.slice(startIdx, re.lastIndex),
		});
		match = re.exec(stripped);
	}
	return sites;
}

/**
 * Scan a single C++ source's text for service-registration call sites.
 * `file` is accepted for symmetry with the other parsers; the finder itself
 * doesn't read or write it.
 */
export function findRegistrationSites(text: string, _file: string): RegistrationFinderResult {
	const stripped = stripComments(text);
	const sites: RegistrationSite[] = [
		...findAddServiceSites(stripped),
		...findBinderServicePublishSites(stripped),
		...findRegisterAsServiceSites(stripped),
	];
	sites.sort((a, b) => a.line - b.line || a.col - b.col);
	return { sites };
}
