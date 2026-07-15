/**
 * AIDL parser — v0.1 grammar subset.
 *
 * Scope:
 *   - package_decl, import, interface (+oneway), method (+oneway/in/out/inout),
 *     parcelable forward-decl, annotations (captured raw, not acted on).
 *   - Skip-with-diagnostic: structured parcelable bodies, union, enum,
 *     const declarations, nested types.
 *
 * Pure function: string → typed AST. No I/O, no LSP, no process deps.
 */

export interface AidlFile {
	path?: string;
	packageName: string;
	imports: string[];
	declarations: AidlDeclaration[];
	diagnostics: ParseDiagnostic[];
}

export type AidlDeclaration = AidlInterface | AidlParcelableForward;

export interface AidlInterface {
	kind: "interface";
	name: string;
	fqn: string;
	oneway: boolean;
	annotations: AidlAnnotation[];
	methods: AidlMethod[];
	line: number;
	col: number;
}

export interface AidlParcelableForward {
	kind: "parcelable-forward";
	name: string;
	fqn: string;
	annotations: AidlAnnotation[];
	line: number;
	col: number;
}

export interface AidlMethod {
	name: string;
	returnType: AidlType;
	params: AidlParam[];
	oneway: boolean;
	annotations: AidlAnnotation[];
	line: number;
	col: number;
}

export interface AidlParam {
	name: string;
	type: AidlType;
	direction: "in" | "out" | "inout" | null;
	annotations: AidlAnnotation[];
}

export interface AidlType {
	qname: string;
	generics: AidlType[];
	array: boolean;
}

export interface AidlAnnotation {
	name: string;
	args?: string;
}

export interface ParseDiagnostic {
	severity: "error" | "warning";
	message: string;
	line: number;
	col: number;
}

export interface ParseResult {
	ok: boolean;
	file: AidlFile;
}

export function parseAidl(source: string, path?: string): ParseResult {
	const tokens = tokenize(source);
	const parser = new Parser(tokens, source, path);
	const file = parser.parseFile();
	const hasErrors = file.diagnostics.some(d => d.severity === "error");
	return { ok: !hasErrors, file };
}

// --------------------------------------------------------------------------
// Tokenizer
// --------------------------------------------------------------------------

interface Token {
	kind: "ident" | "punct" | "eof";
	value: string;
	line: number;
	col: number;
}

const PUNCT_CHARS = "{}()<>[],;@.=";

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
			while (end < src.length && /[A-Za-z0-9_]/.test(src[end] as string)) end++;
			const value = src.slice(i, end);
			advance(end - i);
			tokens.push({ kind: "ident", value, line: startLine, col: startCol });
			continue;
		}

		if (ch !== undefined && PUNCT_CHARS.includes(ch)) {
			tokens.push({ kind: "punct", value: ch, line, col });
			advance(1);
			continue;
		}

		if (ch === '"' || ch === "'") {
			const quote = ch;
			const startLine = line;
			const startCol = col;
			advance(1);
			let value = quote;
			while (i < src.length && src[i] !== quote) {
				if (src[i] === "\\" && i + 1 < src.length) {
					value += (src[i] as string) + (src[i + 1] as string);
					advance(2);
				} else {
					value += src[i] as string;
					advance(1);
				}
			}
			if (i < src.length) {
				value += quote;
				advance(1);
			}
			tokens.push({ kind: "ident", value, line: startLine, col: startCol });
			continue;
		}

		if (ch !== undefined && /[0-9-]/.test(ch)) {
			const startLine = line;
			const startCol = col;
			let end = i;
			while (end < src.length && /[0-9A-Za-z._+-]/.test(src[end] as string)) end++;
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

// --------------------------------------------------------------------------
// Parser
// --------------------------------------------------------------------------

const KEYWORDS = new Set([
	"package",
	"import",
	"interface",
	"parcelable",
	"oneway",
	"in",
	"out",
	"inout",
	"union",
	"enum",
	"const",
]);

class Parser {
	#pos = 0;
	#diagnostics: ParseDiagnostic[] = [];
	readonly #tokens: Token[];
	readonly #source: string;
	readonly #path?: string;

	constructor(tokens: Token[], source: string, path?: string) {
		this.#tokens = tokens;
		this.#source = source;
		this.#path = path;
	}

	parseFile(): AidlFile {
		const file: AidlFile = {
			path: this.#path,
			packageName: "",
			imports: [],
			declarations: [],
			diagnostics: this.#diagnostics,
		};

		if (this.#peekIdent("package")) {
			file.packageName = this.#parsePackage();
		} else {
			this.#error("missing package declaration", this.#peek());
		}

		while (this.#peekIdent("import")) {
			const imp = this.#parseImport();
			if (imp) file.imports.push(imp);
		}

		while (!this.#atEnd()) {
			const decl = this.#parseTopLevelDecl(file.packageName);
			if (decl) file.declarations.push(decl);
		}

		return file;
	}

	#parsePackage(): string {
		this.#expectIdent("package");
		const qname = this.#parseQname();
		this.#expectPunct(";");
		return qname;
	}

	#parseImport(): string | null {
		this.#expectIdent("import");
		const qname = this.#parseQname();
		this.#expectPunct(";");
		return qname;
	}

	#parseTopLevelDecl(pkg: string): AidlDeclaration | null {
		const annotations = this.#parseAnnotations();

		let oneway = false;
		if (this.#peekIdent("oneway")) {
			const onewayTok = this.#consume();
			if (!this.#peekIdent("interface")) {
				this.#warn(`'oneway' expected before 'interface' at top level; skipping`, onewayTok);
				this.#skipToSemiOrBrace();
				return null;
			}
			oneway = true;
		}

		if (this.#peekIdent("interface")) {
			return this.#parseInterface(pkg, oneway, annotations);
		}
		if (this.#peekIdent("parcelable")) {
			return this.#parseParcelable(pkg, annotations);
		}

		const tok = this.#peek();
		if (tok.kind === "eof") return null;

		if (this.#peekIdent("union") || this.#peekIdent("enum")) {
			this.#warn(`unsupported top-level '${tok.value}' declaration — v0.1 skips; see future work`, tok);
			this.#skipBalancedBlockOrToSemi();
			return null;
		}

		this.#warn(`unexpected top-level token '${tok.value}' (${tok.kind}); skipping to next ';' or '}'`, tok);
		this.#skipBalancedBlockOrToSemi();
		return null;
	}

	#parseInterface(pkg: string, oneway: boolean, annotations: AidlAnnotation[]): AidlInterface | null {
		const kw = this.#expectIdent("interface");
		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;
		const name = nameTok.value;
		const fqn = pkg ? `${pkg}.${name}` : name;

		this.#expectPunct("{");

		const methods: AidlMethod[] = [];
		while (!this.#atEnd() && !this.#peekPunct("}")) {
			const method = this.#parseMethodOrSkip(oneway);
			if (method) methods.push(method);
		}
		this.#expectPunct("}");

		return {
			kind: "interface",
			name,
			fqn,
			oneway,
			annotations,
			methods,
			line: kw?.line ?? 0,
			col: kw?.col ?? 0,
		};
	}

	#parseMethodOrSkip(interfaceIsOneway: boolean): AidlMethod | null {
		const annotations = this.#parseAnnotations();

		if (this.#peekIdent("const")) {
			const tok = this.#consume();
			this.#warn(`'const' inside interface unsupported in v0.1; skipping`, tok);
			this.#skipBalancedBlockOrToSemi();
			return null;
		}

		let oneway = interfaceIsOneway;
		if (this.#peekIdent("oneway")) {
			this.#consume();
			oneway = true;
		}

		const typeStart = this.#peek();
		const returnType = this.#parseType();
		if (!returnType) {
			this.#skipBalancedBlockOrToSemi();
			return null;
		}

		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;

		this.#expectPunct("(");
		const params: AidlParam[] = [];
		while (!this.#peekPunct(")") && !this.#atEnd()) {
			const param = this.#parseParam();
			if (param) params.push(param);
			if (!this.#peekPunct(",")) break;
			this.#consume();
		}
		this.#expectPunct(")");

		while (!this.#atEnd() && !this.#peekPunct(";")) {
			this.#consume();
		}
		this.#expectPunct(";");

		return {
			name: nameTok.value,
			returnType,
			params,
			oneway,
			annotations,
			line: typeStart.line,
			col: typeStart.col,
		};
	}

	#parseParam(): AidlParam | null {
		const annotations = this.#parseAnnotations();

		let direction: AidlParam["direction"] = null;
		if (this.#peekIdent("in") || this.#peekIdent("out") || this.#peekIdent("inout")) {
			direction = this.#consume().value as "in" | "out" | "inout";
		}

		annotations.push(...this.#parseAnnotations());

		const type = this.#parseType();
		if (!type) return null;

		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;

		return { name: nameTok.value, type, direction, annotations };
	}

	#parseParcelable(pkg: string, annotations: AidlAnnotation[]): AidlDeclaration | null {
		const kw = this.#expectIdent("parcelable");
		const nameTok = this.#expectIdentAny();
		if (!nameTok) return null;
		const name = nameTok.value;
		const fqn = pkg ? `${pkg}.${name}` : name;

		if (this.#peekPunct(";")) {
			this.#consume();
			return {
				kind: "parcelable-forward",
				name,
				fqn,
				annotations,
				line: kw?.line ?? 0,
				col: kw?.col ?? 0,
			};
		}

		if (this.#peekPunct("{")) {
			this.#warn(
				`structured parcelable body unsupported in v0.1; recording '${name}' as forward-decl and skipping body`,
				nameTok,
			);
			this.#skipBalancedBlockOrToSemi();
			return {
				kind: "parcelable-forward",
				name,
				fqn,
				annotations,
				line: kw?.line ?? 0,
				col: kw?.col ?? 0,
			};
		}

		this.#error(`unexpected token after parcelable '${name}'; expected ';' or '{'`, this.#peek());
		this.#skipBalancedBlockOrToSemi();
		return null;
	}

	#parseAnnotations(): AidlAnnotation[] {
		const out: AidlAnnotation[] = [];
		while (this.#peekPunct("@")) {
			this.#consume();
			const name = this.#expectIdentAny();
			if (!name) break;
			let args: string | undefined;
			if (this.#peekPunct("(")) {
				args = this.#captureBalancedParens();
			}
			out.push({ name: name.value, args });
		}
		return out;
	}

	#parseType(): AidlType | null {
		const qnameTok = this.#peek();
		if (qnameTok.kind !== "ident") {
			this.#error(`expected type name, got '${qnameTok.value}'`, qnameTok);
			return null;
		}
		const qname = this.#parseQname();
		const generics: AidlType[] = [];
		if (this.#peekPunct("<")) {
			this.#consume();
			while (!this.#peekPunct(">") && !this.#atEnd()) {
				const g = this.#parseType();
				if (g) generics.push(g);
				if (this.#peekPunct(",")) {
					this.#consume();
					continue;
				}
				break;
			}
			this.#expectPunct(">");
		}
		let array = false;
		if (this.#peekPunct("[")) {
			this.#consume();
			this.#expectPunct("]");
			array = true;
		}
		return { qname, generics, array };
	}

	#parseQname(): string {
		const parts: string[] = [];
		const first = this.#expectIdentAny();
		if (!first) return "";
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
		return this.#tokens[this.#pos] as Token;
	}

	#atEnd(): boolean {
		return this.#peek().kind === "eof";
	}

	#consume(): Token {
		const t = this.#tokens[this.#pos] as Token;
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
		if (t.kind === "ident" && !KEYWORDS.has(t.value)) return this.#consume();
		if (t.kind === "ident") {
			return this.#consume();
		}
		this.#error(`expected identifier, got '${t.value}'`, t);
		return null;
	}

	#expectPunct(value: string): Token | null {
		const t = this.#peek();
		if (t.kind === "punct" && t.value === value) return this.#consume();
		this.#error(`expected '${value}', got '${t.value}'`, t);
		return null;
	}

	#captureBalancedParens(): string {
		const open = this.#consume();
		const start = offsetFor(this.#source, open.line, open.col) + 1;
		let depth = 1;
		let endTok: Token = open;
		while (!this.#atEnd() && depth > 0) {
			const t = this.#consume();
			endTok = t;
			if (t.kind === "punct" && t.value === "(") depth++;
			else if (t.kind === "punct" && t.value === ")") depth--;
		}
		const end = offsetFor(this.#source, endTok.line, endTok.col);
		return this.#source.slice(start, end).trim();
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

	#skipToSemiOrBrace(): void {
		while (!this.#atEnd()) {
			const t = this.#peek();
			if (t.kind === "punct" && (t.value === ";" || t.value === "{")) return;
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

function offsetFor(source: string, line: number, col: number): number {
	let i = 0;
	let l = 1;
	let c = 1;
	while (i < source.length) {
		if (l === line && c === col) return i;
		if (source[i] === "\n") {
			l++;
			c = 1;
		} else {
			c++;
		}
		i++;
	}
	return source.length;
}
