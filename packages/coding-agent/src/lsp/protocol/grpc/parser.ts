/**
 * .proto parser — proto3 grammar subset focused on service navigation.
 *
 * Scope:
 *   - syntax preamble (proto2 / proto3), package, import (incl. public/weak),
 *     option (skipped, recorded as raw), service { rpc Method(req) returns (resp); }
 *     incl. client/server/bidi streaming and trailing { ... } option blocks,
 *     message + enum (name + line only — bodies skipped, recorded as forward-decls
 *     so consumers can resolve cross-file references later).
 *   - Comments: line (//) and block.
 *
 * Out of scope: extensions, oneofs, maps within message bodies,
 * reserved fields, custom options' nested messages. None block the gRPC tool
 * surface — they live inside `message { ... }` bodies which we skip-with-shape.
 *
 * Sample inputs:
 *
 *   syntax = "proto3";
 *   package com.quest.config;
 *   import "google/protobuf/empty.proto";
 *   service ConfigService {
 *     rpc GetConfig(ConfigRequest) returns (ConfigResponse);
 *     rpc DeleteConfig(ConfigRequest) returns (.google.protobuf.Empty);
 *   }
 *
 *   service StreamService {
 *     rpc BidiStream(stream Frame) returns (stream Ack) {
 *       option idempotency_level = NO_SIDE_EFFECTS;
 *     }
 *   }
 *
 * Pure function: string → typed AST. No I/O, no LSP, no process deps.
 */

export interface ProtoFile {
	path?: string;
	syntax: "proto2" | "proto3" | "unknown";
	packageName: string;
	imports: ProtoImport[];
	declarations: ProtoDeclaration[];
	diagnostics: ParseDiagnostic[];
}

export interface ProtoImport {
	path: string;
	modifier: "public" | "weak" | null;
}

export type ProtoDeclaration = ProtoService | ProtoMessageForward | ProtoEnumForward;

export interface ProtoService {
	kind: "service";
	name: string;
	fqn: string;
	methods: ProtoRpcMethod[];
	line: number;
	col: number;
}

export interface ProtoRpcMethod {
	name: string;
	requestType: string;
	responseType: string;
	clientStreaming: boolean;
	serverStreaming: boolean;
	line: number;
	col: number;
}

export interface ProtoMessageForward {
	kind: "message-forward";
	name: string;
	fqn: string;
	line: number;
	col: number;
}

export interface ProtoEnumForward {
	kind: "enum-forward";
	name: string;
	fqn: string;
	line: number;
	col: number;
}

export interface ParseDiagnostic {
	severity: "error" | "warning";
	message: string;
	line: number;
	col: number;
}

export interface ParseResult {
	ok: boolean;
	file: ProtoFile;
}

/**
 * Parse a `.proto` source string into a typed AST plus diagnostics.
 *
 * `ok` is `false` iff any diagnostic has `severity: 'error'`.
 */
export function parseProto(source: string, path?: string): ParseResult {
	const tokens = tokenize(source);
	const parser = new Parser(tokens, path);
	const file = parser.parseFile();
	const hasErrors = file.diagnostics.some(d => d.severity === "error");
	return { ok: !hasErrors, file };
}

// --------------------------------------------------------------------------
// Tokenizer
// --------------------------------------------------------------------------

interface Token {
	kind: "ident" | "string" | "punct" | "eof";
	value: string;
	line: number;
	col: number;
}

const PUNCT_CHARS = "{}()<>[],;.=:";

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

		if (/[A-Za-z_]/.test(ch)) {
			const startLine = line;
			const startCol = col;
			let end = i;
			while (end < src.length && /[A-Za-z0-9_]/.test(src[end])) end++;
			const value = src.slice(i, end);
			advance(end - i);
			tokens.push({ kind: "ident", value, line: startLine, col: startCol });
			continue;
		}

		if (PUNCT_CHARS.includes(ch)) {
			tokens.push({ kind: "punct", value: ch, line, col });
			advance(1);
			continue;
		}

		if (ch === '"' || ch === "'") {
			const quote = ch;
			const startLine = line;
			const startCol = col;
			advance(1);
			let value = "";
			while (i < src.length && src[i] !== quote) {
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

		if (/[0-9-]/.test(ch)) {
			const startLine = line;
			const startCol = col;
			let end = i;
			while (end < src.length && /[0-9A-Za-z._+-]/.test(src[end])) end++;
			const value = src.slice(i, end);
			advance(end - i);
			tokens.push({ kind: "ident", value, line: startLine, col: startCol });
			continue;
		}

		tokens.push({ kind: "punct", value: ch, line, col });
		advance(1);
	}

	tokens.push({ kind: "eof", value: "", line, col });
	return tokens;
}

// --------------------------------------------------------------------------
// Parser
// --------------------------------------------------------------------------

class Parser {
	#pos = 0;
	#diagnostics: ParseDiagnostic[] = [];
	readonly #tokens: Token[];
	readonly #path?: string;

	constructor(tokens: Token[], path?: string) {
		this.#tokens = tokens;
		this.#path = path;
	}

	parseFile(): ProtoFile {
		const file: ProtoFile = {
			path: this.#path,
			syntax: "unknown",
			packageName: "",
			imports: [],
			declarations: [],
			diagnostics: this.#diagnostics,
		};

		while (!this.#atEnd()) {
			if (this.#peekIdent("syntax")) {
				file.syntax = this.#parseSyntax();
				continue;
			}
			if (this.#peekIdent("package")) {
				if (file.packageName) {
					this.#warn("duplicate package declaration", this.#peek());
				}
				file.packageName = this.#parsePackage();
				continue;
			}
			if (this.#peekIdent("import")) {
				const imp = this.#parseImport();
				if (imp) file.imports.push(imp);
				continue;
			}
			if (this.#peekIdent("option")) {
				this.#skipOption();
				continue;
			}
			if (this.#peekIdent("service")) {
				const svc = this.#parseService(file.packageName);
				if (svc) file.declarations.push(svc);
				continue;
			}
			if (this.#peekIdent("message")) {
				const msg = this.#parseMessageForward(file.packageName);
				if (msg) file.declarations.push(msg);
				continue;
			}
			if (this.#peekIdent("enum")) {
				const en = this.#parseEnumForward(file.packageName);
				if (en) file.declarations.push(en);
				continue;
			}
			if (this.#peekIdent("extend")) {
				// proto2 extend block — skip body, no surface impact for gRPC tools.
				const tok = this.#consume();
				this.#warn("'extend' block skipped (proto2; not used by gRPC tools)", tok);
				this.#skipBalancedBlock();
				continue;
			}

			const tok = this.#peek();
			if (tok.kind === "eof") break;
			this.#warn(`unexpected top-level token '${tok.value}' (${tok.kind}); skipping`, tok);
			this.#skipBalancedBlockOrToSemi();
		}

		return file;
	}

	#parseSyntax(): "proto2" | "proto3" | "unknown" {
		this.#expectIdent("syntax");
		this.#expectPunct("=");
		const valueTok = this.#peek();
		let v: "proto2" | "proto3" | "unknown" = "unknown";
		if (valueTok.kind === "string") {
			this.#consume();
			if (valueTok.value === "proto2") v = "proto2";
			else if (valueTok.value === "proto3") v = "proto3";
			else this.#warn(`unknown syntax value '${valueTok.value}'`, valueTok);
		} else {
			this.#error(`expected string after 'syntax =', got '${valueTok.value}'`, valueTok);
		}
		this.#expectPunct(";");
		return v;
	}

	#parsePackage(): string {
		this.#expectIdent("package");
		const qname = this.#parseQname();
		this.#expectPunct(";");
		return qname;
	}

	#parseImport(): ProtoImport | null {
		this.#expectIdent("import");
		let modifier: "public" | "weak" | null = null;
		if (this.#peekIdent("public")) {
			this.#consume();
			modifier = "public";
		} else if (this.#peekIdent("weak")) {
			this.#consume();
			modifier = "weak";
		}
		const pathTok = this.#peek();
		if (pathTok.kind !== "string") {
			this.#error(`expected string import path, got '${pathTok.value}'`, pathTok);
			this.#skipToSemi();
			return null;
		}
		this.#consume();
		this.#expectPunct(";");
		return { path: pathTok.value, modifier };
	}

	#skipOption(): void {
		// option name = value;  OR  option (name) = { ... };
		this.#consume(); // 'option'
		while (!this.#atEnd()) {
			const t = this.#peek();
			if (t.kind === "punct" && t.value === "{") {
				this.#skipBalancedBlock();
				continue;
			}
			if (t.kind === "punct" && t.value === ";") {
				this.#consume();
				return;
			}
			this.#consume();
		}
	}

	#parseService(pkg: string): ProtoService | null {
		const kw = this.#expectIdent("service");
		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;
		const name = nameTok.value;
		const fqn = pkg ? `${pkg}.${name}` : name;

		this.#expectPunct("{");
		const methods: ProtoRpcMethod[] = [];
		while (!this.#atEnd() && !this.#peekPunct("}")) {
			if (this.#peekIdent("rpc")) {
				const m = this.#parseRpcMethod();
				if (m) methods.push(m);
				continue;
			}
			if (this.#peekIdent("option")) {
				this.#skipOption();
				continue;
			}
			// Unknown service-level construct — skip safely.
			const tok = this.#peek();
			this.#warn(`unexpected token '${tok.value}' inside service ${name}; skipping`, tok);
			this.#skipBalancedBlockOrToSemi();
		}
		this.#expectPunct("}");

		return {
			kind: "service",
			name,
			fqn,
			methods,
			line: kw?.line ?? 0,
			col: kw?.col ?? 0,
		};
	}

	#parseRpcMethod(): ProtoRpcMethod | null {
		const kw = this.#expectIdent("rpc");
		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;

		this.#expectPunct("(");
		let clientStreaming = false;
		if (this.#peekIdent("stream")) {
			this.#consume();
			clientStreaming = true;
		}
		const requestType = this.#parseQname();
		this.#expectPunct(")");

		if (!this.#peekIdent("returns")) {
			this.#error(`expected 'returns' after rpc params, got '${this.#peek().value}'`, this.#peek());
			this.#skipBalancedBlockOrToSemi();
			return null;
		}
		this.#consume(); // 'returns'

		this.#expectPunct("(");
		let serverStreaming = false;
		if (this.#peekIdent("stream")) {
			this.#consume();
			serverStreaming = true;
		}
		const responseType = this.#parseQname();
		this.#expectPunct(")");

		// Optional trailing `{ option ...; }` block or bare `;`.
		if (this.#peekPunct("{")) {
			this.#skipBalancedBlock();
		} else if (this.#peekPunct(";")) {
			this.#consume();
		} else {
			this.#warn(`expected ';' or '{' after rpc ${nameTok.value}(...), got '${this.#peek().value}'`, this.#peek());
			this.#skipBalancedBlockOrToSemi();
		}

		return {
			name: nameTok.value,
			requestType,
			responseType,
			clientStreaming,
			serverStreaming,
			line: kw?.line ?? 0,
			col: kw?.col ?? 0,
		};
	}

	#parseMessageForward(pkg: string): ProtoMessageForward | null {
		const kw = this.#expectIdent("message");
		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;
		const name = nameTok.value;
		const fqn = pkg ? `${pkg}.${name}` : name;
		this.#skipBalancedBlock();
		return {
			kind: "message-forward",
			name,
			fqn,
			line: kw?.line ?? 0,
			col: kw?.col ?? 0,
		};
	}

	#parseEnumForward(pkg: string): ProtoEnumForward | null {
		const kw = this.#expectIdent("enum");
		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;
		const name = nameTok.value;
		const fqn = pkg ? `${pkg}.${name}` : name;
		this.#skipBalancedBlock();
		return {
			kind: "enum-forward",
			name,
			fqn,
			line: kw?.line ?? 0,
			col: kw?.col ?? 0,
		};
	}

	#parseQname(): string {
		const parts: string[] = [];
		// Allow leading '.' for fully-qualified type names (.foo.Bar).
		if (this.#peekPunct(".")) {
			this.#consume();
			parts.push("");
		}
		const first = this.#expectIdentAny();
		if (!first) return parts.join(".");
		parts.push(first.value);
		while (this.#peekPunct(".")) {
			this.#consume();
			const next = this.#expectIdentAny();
			if (!next) break;
			parts.push(next.value);
		}
		return parts.join(".");
	}

	// ----- helpers -----

	#peek(): Token {
		return this.#tokens[this.#pos]!;
	}

	#atEnd(): boolean {
		return this.#peek().kind === "eof";
	}

	#consume(): Token {
		const t = this.#tokens[this.#pos]!;
		if (t.kind !== "eof") this.#pos++;
		return t;
	}

	#peekIdent(value: string): boolean {
		const t = this.#peek();
		return t.kind === "ident" && t.value === value;
	}

	#peekPunct(value: string): boolean {
		const t = this.#peek();
		return t.kind === "punct" && t.value === value;
	}

	#expectIdent(value: string): Token | null {
		const t = this.#peek();
		if (t.kind === "ident" && t.value === value) return this.#consume();
		this.#error(`expected '${value}', got '${t.value}'`, t);
		return null;
	}

	#expectIdentAny(): Token | null {
		const t = this.#peek();
		if (t.kind === "ident") return this.#consume();
		this.#error(`expected identifier, got '${t.value}'`, t);
		return null;
	}

	#expectPunct(value: string): Token | null {
		const t = this.#peek();
		if (t.kind === "punct" && t.value === value) return this.#consume();
		this.#error(`expected '${value}', got '${t.value}'`, t);
		return null;
	}

	#skipBalancedBlock(): void {
		if (!this.#peekPunct("{")) return;
		this.#consume();
		let depth = 1;
		while (!this.#atEnd() && depth > 0) {
			const t = this.#consume();
			if (t.kind === "punct" && t.value === "{") depth++;
			else if (t.kind === "punct" && t.value === "}") depth--;
		}
	}

	#skipBalancedBlockOrToSemi(): void {
		let depth = 0;
		while (!this.#atEnd()) {
			const t = this.#peek();
			if (t.kind === "punct" && t.value === "{") {
				depth++;
				this.#consume();
				continue;
			}
			if (t.kind === "punct" && t.value === "}") {
				if (depth > 0) {
					depth--;
					this.#consume();
					if (depth === 0) return;
					continue;
				}
				return;
			}
			if (t.kind === "punct" && t.value === ";" && depth === 0) {
				this.#consume();
				return;
			}
			this.#consume();
		}
	}

	#skipToSemi(): void {
		while (!this.#atEnd()) {
			const t = this.#peek();
			if (t.kind === "punct" && t.value === ";") {
				this.#consume();
				return;
			}
			this.#consume();
		}
	}

	#error(message: string, at: Token): void {
		this.#diagnostics.push({
			severity: "error",
			message,
			line: at.line,
			col: at.col,
		});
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
