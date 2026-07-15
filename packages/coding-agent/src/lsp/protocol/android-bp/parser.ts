/**
 * Android.bp (Soong / Blueprint) parser.
 *
 * Scope: extract module declarations with their type, name, and source
 * position. Property values are NOT deep-parsed — body extraction lives
 * in `build-graph/bp-module-deps.ts`. Custom-type passthrough is
 * preserved (any top-level identifier can be a module type, including
 * `gradle_android_app` and `gradle_android_library`); schema recognition
 * happens at graph-construction time, not here.
 *
 */

import type { BpDiagnostic, BpFile, BpModule, BpParseResult } from "./types";

interface Token {
	kind: "ident" | "string" | "punct" | "eof";
	value: string;
	line: number;
	col: number;
}

const PUNCT_CHARS = "{}[](),:=+";

export function parseAndroidBp(source: string, path?: string): BpParseResult {
	const tokens = tokenize(source);
	const parser = new BpParser(tokens, path);
	const file = parser.parseFile();
	const hasErrors = file.diagnostics.some(d => d.severity === "error");
	return { ok: !hasErrors, file };
}

function tokenize(src: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	let line = 1;
	let col = 1;

	const advance = (n: number): void => {
		for (let k = 0; k < n; k++) {
			if (src[i] === "\n") {
				line++;
				col = 1;
			} else {
				col++;
			}
			i++;
		}
	};

	while (i < src.length) {
		const ch = src[i];
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			advance(1);
			continue;
		}
		if (ch === "/" && src[i + 1] === "/") {
			while (i < src.length && src[i] !== "\n") advance(1);
			continue;
		}
		if (ch === "/" && src[i + 1] === "*") {
			advance(2);
			while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) advance(1);
			if (i < src.length) advance(2);
			continue;
		}
		if (ch !== undefined && /[A-Za-z_]/.test(ch)) {
			const startLine = line;
			const startCol = col;
			let end = i;
			while (end < src.length) {
				const c = src[end];
				if (c === undefined || !/[A-Za-z0-9_]/.test(c)) break;
				end++;
			}
			const value = src.slice(i, end);
			advance(end - i);
			tokens.push({ kind: "ident", value, line: startLine, col: startCol });
			continue;
		}
		if (ch === '"') {
			const startLine = line;
			const startCol = col;
			advance(1);
			let value = "";
			while (i < src.length && src[i] !== '"') {
				if (src[i] === "\\" && i + 1 < src.length) {
					value += src[i + 1];
					advance(2);
				} else {
					value += src[i];
					advance(1);
				}
			}
			if (i < src.length) advance(1);
			tokens.push({ kind: "string", value, line: startLine, col: startCol });
			continue;
		}
		if (ch !== undefined && PUNCT_CHARS.includes(ch)) {
			tokens.push({ kind: "punct", value: ch, line, col });
			advance(1);
			continue;
		}
		if (ch !== undefined && /[0-9-]/.test(ch)) {
			const startLine = line;
			const startCol = col;
			let end = i;
			while (end < src.length) {
				const c = src[end];
				if (c === undefined || !/[0-9.]/.test(c)) break;
				end++;
			}
			const value = src.slice(i, end);
			advance(end - i);
			tokens.push({ kind: "ident", value, line: startLine, col: startCol });
			continue;
		}
		tokens.push({ kind: "punct", value: ch ?? "", line, col });
		advance(1);
	}

	tokens.push({ kind: "eof", value: "", line, col });
	return tokens;
}

class BpParser {
	#pos = 0;
	readonly #diagnostics: BpDiagnostic[] = [];
	readonly #tokens: Token[];
	readonly #path: string | undefined;

	constructor(tokens: Token[], path: string | undefined) {
		this.#tokens = tokens;
		this.#path = path;
	}

	parseFile(): BpFile {
		const file: BpFile = {
			path: this.#path,
			modules: [],
			diagnostics: this.#diagnostics,
		};

		while (!this.#atEnd()) {
			const t = this.#peek();
			if (t.kind !== "ident") {
				this.#warn(`unexpected '${t.value}' at top level; skipping`, t);
				this.#consume();
				continue;
			}
			const next = this.#peekN(1);
			if (next.kind === "punct" && next.value === "{") {
				const mod = this.#parseModule();
				if (mod) file.modules.push(mod);
			} else if (next.kind === "punct" && (next.value === "=" || next.value === "+")) {
				this.#consume();
				this.#consume();
				if (this.#peekPunct("=")) this.#consume();
				this.#skipValue();
			} else {
				this.#warn(`unexpected token '${next.value}' after '${t.value}'`, next);
				this.#consume();
			}
		}

		return file;
	}

	#parseModule(): BpModule | null {
		const typeTok = this.#consume();
		this.#expectPunct("{");

		let name = "";
		let depth = 1;
		while (!this.#atEnd() && depth > 0) {
			const t = this.#peek();
			if (t.kind === "punct" && t.value === "{") {
				depth++;
				this.#consume();
				continue;
			}
			if (t.kind === "punct" && t.value === "}") {
				depth--;
				this.#consume();
				if (depth === 0) break;
				continue;
			}
			if (depth === 1 && t.kind === "ident" && t.value === "name") {
				const colon = this.#peekN(1);
				const str = this.#peekN(2);
				if (colon.kind === "punct" && colon.value === ":" && str.kind === "string") {
					name = str.value;
					this.#consume();
					this.#consume();
					this.#consume();
					continue;
				}
			}
			this.#consume();
		}

		return {
			type: typeTok.value,
			name,
			line: typeTok.line,
			col: typeTok.col,
		};
	}

	#skipValue(): void {
		let depth = 0;
		while (!this.#atEnd()) {
			const t = this.#peek();
			if (t.kind === "punct" && (t.value === "{" || t.value === "[" || t.value === "(")) {
				depth++;
				this.#consume();
				continue;
			}
			if (t.kind === "punct" && (t.value === "}" || t.value === "]" || t.value === ")")) {
				if (depth > 0) {
					depth--;
					this.#consume();
					continue;
				}
				return;
			}
			if (depth === 0 && t.kind === "ident") {
				const next = this.#peekN(1);
				if (next.kind === "punct" && (next.value === "{" || next.value === "=" || next.value === "+")) return;
			}
			this.#consume();
		}
	}

	#peek(): Token {
		return this.#tokens[this.#pos]!;
	}

	#peekN(n: number): Token {
		return this.#tokens[Math.min(this.#pos + n, this.#tokens.length - 1)]!;
	}

	#atEnd(): boolean {
		return this.#peek().kind === "eof";
	}

	#consume(): Token {
		const t = this.#tokens[this.#pos]!;
		if (t.kind !== "eof") this.#pos++;
		return t;
	}

	#peekPunct(value: string): boolean {
		const t = this.#peek();
		return t.kind === "punct" && t.value === value;
	}

	#expectPunct(value: string): Token | null {
		const t = this.#peek();
		if (t.kind === "punct" && t.value === value) return this.#consume();
		this.#warn(`expected '${value}', got '${t.value}'`, t);
		return null;
	}

	#warn(message: string, at: Token): void {
		this.#diagnostics.push({
			severity: "warning",
			message,
			line: at.line,
			col: at.col,
		});
	}
}
