/**
 * Class-FQN extractor for Java + Kotlin sources.
 *
 * Pure function: `(source, fileName?) → ParsedClassFile`. Strips comments
 * and string literals before walking braces; matches a top-level
 * `package` declaration and every top-level type declaration the file
 * contributes.
 *
 * Scope:
 *   - Java: `package <fqn>;` + top-level `class` / `interface` / `enum` /
 *     `record` / `@interface`. Modifiers: public/protected/private/
 *     abstract/final/static/sealed/non-sealed/strictfp/default.
 *   - Kotlin: `package <fqn>` + top-level `class` / `interface` / `object`
 *     / `enum class` / `data class` / `sealed class` / `annotation class`
 *     / `value class` / `inline class`.
 *   - Inner / nested types are NOT indexed (brace-depth filter at depth 0).
 */

import type { ClassDecl, DeclKind, ParsedClassFile } from "./types";

export function parseClassFile(source: string, fileName?: string): ParsedClassFile {
	const language: "java" | "kotlin" = (fileName ?? "").endsWith(".kt") ? "kotlin" : "java";
	const stripped = stripCommentsAndStrings(source);
	return {
		packageName: extractPackage(stripped, language),
		language,
		decls: language === "kotlin" ? extractKotlinDecls(stripped) : extractJavaDecls(stripped),
	};
}

// ---------------------------------------------------------------------------
// Comment + string scrubber. Preserves newlines so line/col math survives.
// ---------------------------------------------------------------------------

function stripCommentsAndStrings(text: string): string {
	let out = "";
	let i = 0;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		const next = text[i + 1];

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
		if (ch === '"' && next === '"' && text[i + 2] === '"') {
			out += "   ";
			i += 3;
			while (i < n && !(text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"')) {
				out += text[i] === "\n" ? "\n" : " ";
				i++;
			}
			if (i < n) {
				out += "   ";
				i += 3;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			const quote = ch;
			out += " ";
			i++;
			while (i < n && text[i] !== quote && text[i] !== "\n") {
				if (text[i] === "\\" && i + 1 < n) {
					out += "  ";
					i += 2;
					continue;
				}
				out += " ";
				i++;
			}
			if (i < n && text[i] === quote) {
				out += " ";
				i++;
			}
			continue;
		}
		out += ch ?? "";
		i++;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Package extractor — works for both Java (`;`-terminated) and Kotlin (newline).
// ---------------------------------------------------------------------------

function extractPackage(stripped: string, language: "java" | "kotlin"): string {
	const re = language === "java" ? /(^|\n)\s*package\s+([A-Za-z_][\w.]*)\s*;/ : /(^|\n)\s*package\s+([A-Za-z_][\w.]*)/;
	const m = re.exec(stripped);
	return m ? (m[2] ?? "") : "";
}

// ---------------------------------------------------------------------------
// Java declaration extractor
// ---------------------------------------------------------------------------

const JAVA_MODIFIERS = new Set([
	"public",
	"protected",
	"private",
	"abstract",
	"final",
	"static",
	"sealed",
	"non-sealed",
	"strictfp",
	"default",
]);

function extractJavaDecls(stripped: string): ClassDecl[] {
	const out: ClassDecl[] = [];
	const lines = stripped.split("\n");
	let depth = 0;
	for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
		const line = lines[lineIdx] ?? "";
		if (depth === 0) {
			const decl = parseJavaDeclLine(line);
			if (decl) out.push({ ...decl, line: lineIdx + 1 });
		}
		for (let i = 0; i < line.length; i++) {
			if (line[i] === "{") depth++;
			else if (line[i] === "}") depth--;
		}
	}
	return out;
}

function parseJavaDeclLine(line: string): { kind: DeclKind; name: string; col: number } | null {
	let i = 0;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	while (line[i] === "@") {
		i++;
		while (i < line.length && /[A-Za-z0-9_.]/.test(line[i] ?? "")) i++;
		if (line[i] === "(") {
			let depth = 1;
			i++;
			while (i < line.length && depth > 0) {
				if (line[i] === "(") depth++;
				else if (line[i] === ")") depth--;
				i++;
			}
		}
		while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	}
	while (true) {
		const start = i;
		while (i < line.length && /[A-Za-z-]/.test(line[i] ?? "")) i++;
		const tok = line.slice(start, i);
		if (tok.length === 0) break;
		if (!JAVA_MODIFIERS.has(tok)) {
			i = start;
			break;
		}
		while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	}
	const keywordStart = i;
	while (i < line.length && /[A-Za-z@]/.test(line[i] ?? "")) i++;
	const keyword = line.slice(keywordStart, i);
	let kind: DeclKind | null = null;
	if (keyword === "class") kind = "class";
	else if (keyword === "interface") kind = "interface";
	else if (keyword === "enum") kind = "enum";
	else if (keyword === "record") kind = "record";
	else if (keyword === "@interface") kind = "annotation";
	if (!kind) return null;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	const nameStart = i;
	while (i < line.length && /[A-Za-z0-9_$]/.test(line[i] ?? "")) i++;
	const name = line.slice(nameStart, i);
	if (name.length === 0) return null;
	return { kind, name, col: keywordStart + 1 };
}

// ---------------------------------------------------------------------------
// Kotlin declaration extractor
// ---------------------------------------------------------------------------

const KOTLIN_MODIFIERS = new Set([
	"public",
	"protected",
	"private",
	"internal",
	"abstract",
	"final",
	"open",
	"override",
	"lateinit",
	"tailrec",
	"vararg",
	"noinline",
	"crossinline",
	"reified",
	"expect",
	"actual",
	"external",
	"infix",
	"inline",
	"operator",
	"suspend",
	"companion",
]);

function extractKotlinDecls(stripped: string): ClassDecl[] {
	const out: ClassDecl[] = [];
	const lines = stripped.split("\n");
	let depth = 0;
	for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
		const line = lines[lineIdx] ?? "";
		if (depth === 0) {
			const decl = parseKotlinDeclLine(line);
			if (decl) out.push({ ...decl, line: lineIdx + 1 });
		}
		for (let i = 0; i < line.length; i++) {
			if (line[i] === "{") depth++;
			else if (line[i] === "}") depth--;
		}
	}
	return out;
}

const KOTLIN_PAIR_PREFIXES = new Map<string, DeclKind>([
	["data", "data-class"],
	["sealed", "sealed-class"],
	["enum", "enum-class"],
	["annotation", "annotation-class"],
	["value", "value-class"],
	["inline", "inline-class"],
]);

function parseKotlinDeclLine(line: string): { kind: DeclKind; name: string; col: number } | null {
	let i = 0;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	while (line[i] === "@") {
		i++;
		while (i < line.length && /[A-Za-z0-9_.]/.test(line[i] ?? "")) i++;
		if (line[i] === "(") {
			let depth = 1;
			i++;
			while (i < line.length && depth > 0) {
				if (line[i] === "(") depth++;
				else if (line[i] === ")") depth--;
				i++;
			}
		}
		while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	}
	while (true) {
		const start = i;
		while (i < line.length && /[A-Za-z]/.test(line[i] ?? "")) i++;
		const tok = line.slice(start, i);
		if (tok.length === 0) break;
		let j = i;
		while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
		const followsClass = line.slice(j, j + 6) === "class " || line.slice(j, j + 6) === "class\t";
		if (KOTLIN_PAIR_PREFIXES.has(tok) && followsClass) {
			const kind = KOTLIN_PAIR_PREFIXES.get(tok);
			if (!kind) return null;
			const keywordCol = start + 1;
			let k = j + 5;
			while (k < line.length && (line[k] === " " || line[k] === "\t")) k++;
			const nameStart = k;
			while (k < line.length && /[A-Za-z0-9_]/.test(line[k] ?? "")) k++;
			const name = line.slice(nameStart, k);
			if (name.length === 0) return null;
			return { kind, name, col: keywordCol };
		}
		if (!KOTLIN_MODIFIERS.has(tok)) {
			i = start;
			break;
		}
		i = j;
	}
	const start = i;
	while (i < line.length && /[A-Za-z]/.test(line[i] ?? "")) i++;
	const keyword = line.slice(start, i);
	let kind: DeclKind | null = null;
	if (keyword === "class") kind = "class";
	else if (keyword === "interface") kind = "interface";
	else if (keyword === "object") kind = "object";
	if (!kind) return null;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	const nameStart = i;
	while (i < line.length && /[A-Za-z0-9_]/.test(line[i] ?? "")) i++;
	const name = line.slice(nameStart, i);
	if (name.length === 0) return null;
	return { kind, name, col: start + 1 };
}
