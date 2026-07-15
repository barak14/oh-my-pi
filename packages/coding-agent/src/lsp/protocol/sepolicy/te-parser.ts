/**
 * AOSP `.te` (type-enforcement) file parser.
 *
 * Pure function: string in, AST out. No I/O, no M4 expansion, no policy
 * compile.
 *
 * Statements end at `;`. Inside a statement, whitespace and newlines are
 * not significant. We strip `#` line comments and C-style block comments
 * before tokenising; `"…"` string literals (used by filename transitions)
 * are preserved as a single token.
 *
 * Recognised shapes:
 *   - `type <name>[, <attr>…];`                          → TypeDecl
 *   - `attribute <name>;`                                  → AttributeDecl
 *   - `typeattribute <type> <attr>…;`                      → TypeAttributeAssoc
 *   - `allow <s> <t>:<class> <permset>;`                   → AllowRule
 *   - `neverallow <s> <t>:<class> <permset>;`              → NeverallowRule
 *   - `dontaudit <s> <t>:<class> <permset>;`               → DontauditRule
 *   - `type_transition <s> <t>:<class> <new>[ "name"];`    → TypeTransition
 *   - `<ident>(<args>);`                                   → MacroCall (opaque)
 *
 * Out of scope:
 *   - M4 macro expansion. Macro bodies are opaque; we record name + args.
 *   - Conditional blocks (`if … { … }`).
 *   - `policy.conf` `#include` resolution.
 *   - `class`, `common`, `sid`, `role`, `user`, `mlsconstrain`, …
 *     statements (silently skipped if not in the list above).
 */

import type {
	AllowRule,
	AttributeDecl,
	DontauditRule,
	NeverallowRule,
	TeClass,
	TeParseDiagnostic,
	TeParseResult,
	TePermissionSet,
	TeRule,
	TypeAttributeAssoc,
	TypeDecl,
	TypeTransition,
} from "./types";

export type {
	AllowRule,
	AttributeDecl,
	DontauditRule,
	MacroCall,
	NeverallowRule,
	TeClass,
	TeContext,
	TeParseDiagnostic,
	TeParseResult,
	TePermissionSet,
	TeRule,
	TypeAttributeAssoc,
	TypeDecl,
	TypeTransition,
} from "./types";

/** Keywords that are statement openers we recognise. */
const STATEMENT_KEYWORDS = new Set([
	"type",
	"attribute",
	"typeattribute",
	"allow",
	"neverallow",
	"dontaudit",
	"type_transition",
]);

/** Identifier shape for macro names — letters, digits, underscore. */
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Strip C-style block comments while preserving the newline count so
 * subsequent line numbers stay accurate. Each comment is replaced with a
 * matching number of `\n` characters.
 */
function stripBlockComments(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		if (text[i] === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end === -1) {
				for (let j = i; j < text.length; j++) {
					if (text[j] === "\n") out += "\n";
				}
				return out;
			}
			for (let j = i; j < end + 2; j++) {
				if (text[j] === "\n") out += "\n";
			}
			i = end + 2;
			continue;
		}
		out += text[i];
		i++;
	}
	return out;
}

interface RawStatement {
	/** Statement source with comments stripped, semicolon NOT included. */
	text: string;
	/** 1-based line of the first non-whitespace character. */
	line: number;
}

function truncate(s: string, n = 60): string {
	const collapsed = s.replace(/\s+/g, " ");
	return collapsed.length <= n ? collapsed : `${collapsed.slice(0, n - 1)}…`;
}

/**
 * Walk the input character-by-character, splitting into statements at
 * top-level `;`. Strips `#` line comments. Preserves `"…"` literals.
 * Tracks line numbers for diagnostics. Block comments must already be
 * stripped by `stripBlockComments`.
 */
function splitStatements(text: string): {
	statements: RawStatement[];
	diagnostics: TeParseDiagnostic[];
} {
	const statements: RawStatement[] = [];
	const diagnostics: TeParseDiagnostic[] = [];

	let buf = "";
	let bufLine = 0;
	let line = 1;
	let i = 0;
	let inString = false;

	const flush = (terminated: boolean): void => {
		const trimmed = buf.trim();
		if (trimmed.length > 0) {
			if (!terminated) {
				diagnostics.push({
					severity: "warning",
					line: bufLine,
					message: `unterminated statement (missing ';'): '${truncate(trimmed)}'`,
				});
			} else {
				statements.push({ text: trimmed, line: bufLine });
			}
		}
		buf = "";
		bufLine = 0;
	};

	while (i < text.length) {
		const ch = text[i] as string;

		if (inString) {
			buf += ch;
			if (ch === "\n") {
				line++;
			} else if (ch === "\\" && i + 1 < text.length) {
				buf += text[i + 1] as string;
				if (text[i + 1] === "\n") line++;
				i += 2;
				continue;
			} else if (ch === '"') {
				inString = false;
			}
			i++;
			continue;
		}

		if (ch === "#") {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}

		if (ch === '"') {
			if (buf.trim().length === 0 && bufLine === 0) bufLine = line;
			buf += ch;
			inString = true;
			i++;
			continue;
		}

		if (ch === ";") {
			flush(true);
			i++;
			continue;
		}

		if (ch === "\n") {
			buf += ch;
			line++;
			i++;
			continue;
		}

		if (bufLine === 0 && /\S/.test(ch)) bufLine = line;
		buf += ch;
		i++;
	}

	flush(false);

	return { statements, diagnostics };
}

/**
 * Tokenise a statement body. Whitespace-separated, but `{ … }` brace lists
 * become a single `{…}` token, `:`/`,`/`(`/`)` are split off as
 * standalone tokens, and `"…"` literals are kept whole.
 */
function tokeniseStatement(body: string): string[] {
	const tokens: string[] = [];
	let i = 0;
	while (i < body.length) {
		const ch = body[i] as string;

		if (/\s/.test(ch)) {
			i++;
			continue;
		}

		if (ch === "{") {
			const start = i;
			i++;
			while (i < body.length && body[i] !== "}") i++;
			if (i >= body.length) {
				tokens.push(body.slice(start));
				return tokens;
			}
			tokens.push(body.slice(start, i + 1));
			i++;
			continue;
		}

		if (ch === ":" || ch === "," || ch === "(" || ch === ")") {
			tokens.push(ch);
			i++;
			continue;
		}

		if (ch === '"') {
			const start = i;
			i++;
			while (i < body.length && body[i] !== '"') {
				if (body[i] === "\\" && i + 1 < body.length) i += 2;
				else i++;
			}
			if (i < body.length) i++;
			tokens.push(body.slice(start, i));
			continue;
		}

		const start = i;
		while (
			i < body.length &&
			!/\s/.test(body[i] as string) &&
			body[i] !== ":" &&
			body[i] !== "," &&
			body[i] !== "{" &&
			body[i] !== "}" &&
			body[i] !== "(" &&
			body[i] !== ")" &&
			body[i] !== '"'
		) {
			i++;
		}
		tokens.push(body.slice(start, i));
	}
	return tokens;
}

/** Split inside a `{ … }` brace token into whitespace-separated names. */
function unpackBraceList(token: string): string[] {
	const inner = token.slice(1, -1).trim();
	if (inner.length === 0) return [];
	return inner.split(/\s+/);
}

/** Parse a class slot: either bare identifier or `{ a b c }`. */
function parseClass(token: string): TeClass {
	if (token.startsWith("{")) return unpackBraceList(token);
	return token;
}

/**
 * Parse a permission slot. Accepts:
 *   - `*`            → all
 *   - `~perm`        → complement([perm])
 *   - `~{ a b }`     → complement([a, b])
 *   - `{ a b }`      → list([a, b])
 *   - `perm`         → list([perm])
 */
function parsePermissionSet(tokens: string[], start: number): { perms: TePermissionSet; consumed: number } | null {
	if (start >= tokens.length) return null;
	const head = tokens[start] as string;
	if (head === "*") return { perms: { kind: "all" }, consumed: 1 };
	if (head === "~") {
		const next = tokens[start + 1];
		if (next === undefined) return null;
		if (next.startsWith("{")) {
			return {
				perms: { kind: "complement", permissions: unpackBraceList(next) },
				consumed: 2,
			};
		}
		return {
			perms: { kind: "complement", permissions: [next] },
			consumed: 2,
		};
	}
	if (head.startsWith("~")) {
		const tail = head.slice(1);
		if (tail.startsWith("{")) {
			return {
				perms: { kind: "complement", permissions: unpackBraceList(tail) },
				consumed: 1,
			};
		}
		if (tail.length > 0) {
			return {
				perms: { kind: "complement", permissions: [tail] },
				consumed: 1,
			};
		}
		const next = tokens[start + 1];
		if (next === undefined) return null;
		if (next.startsWith("{")) {
			return {
				perms: { kind: "complement", permissions: unpackBraceList(next) },
				consumed: 2,
			};
		}
		return {
			perms: { kind: "complement", permissions: [next] },
			consumed: 2,
		};
	}
	if (head.startsWith("{")) {
		return {
			perms: { kind: "list", permissions: unpackBraceList(head) },
			consumed: 1,
		};
	}
	return { perms: { kind: "list", permissions: [head] }, consumed: 1 };
}

/**
 * Parse the `<s> <t> : <class> <permset>` tail of allow/neverallow/
 * dontaudit. Returns null on malformed shape; emits a warning (still
 * returning the rule) when there are trailing tokens after the perm set.
 */
function parseAvRuleTail(
	tokens: string[],
	startIdx: number,
	stmt: RawStatement,
	head: "allow" | "neverallow" | "dontaudit",
	diagnostics: TeParseDiagnostic[],
): {
	scontext: string;
	tcontext: string;
	tclass: TeClass;
	permissions: TePermissionSet;
} | null {
	const flat: string[] = [];
	for (let i = startIdx; i < tokens.length; i++) {
		const tok = tokens[i] as string;
		const colonIdx = tok.indexOf(":");
		if (colonIdx === -1 || tok.startsWith("{") || tok.startsWith('"')) {
			flat.push(tok);
			continue;
		}
		if (colonIdx > 0) flat.push(tok.slice(0, colonIdx));
		flat.push(":");
		if (colonIdx + 1 < tok.length) flat.push(tok.slice(colonIdx + 1));
	}

	if (flat.length < 5) return null;
	const scontext = flat[0] as string;
	const tcontext = flat[1] as string;
	if (flat[2] !== ":") return null;
	const tclass = parseClass(flat[3] as string);
	const perm = parsePermissionSet(flat, 4);
	if (!perm) return null;
	if (4 + perm.consumed < flat.length) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `unexpected trailing tokens in ${head} rule: '${truncate(stmt.text)}'`,
		});
	}
	return { scontext, tcontext, tclass, permissions: perm.perms };
}

/**
 * Parse a macro call shape: `<ident>(args)` where `args` is comma-separated
 * tokens. We do NOT expand the body. We DO respect nested parens.
 */
function parseMacroCall(body: string): { name: string; args: string[] } | null {
	const open = body.indexOf("(");
	if (open <= 0) return null;
	const name = body.slice(0, open).trim();
	if (!IDENT_RE.test(name)) return null;
	let depth = 0;
	let close = -1;
	let inString = false;
	for (let i = open; i < body.length; i++) {
		const ch = body[i] as string;
		if (inString) {
			if (ch === '"' && body[i - 1] !== "\\") inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "(") {
			depth++;
		} else if (ch === ")") {
			depth--;
			if (depth === 0) {
				close = i;
				break;
			}
		}
	}
	if (close === -1) return null;
	const trailing = body.slice(close + 1).trim();
	if (trailing.length > 0) return null;
	const inner = body.slice(open + 1, close);
	const args: string[] = [];
	let depth2 = 0;
	let start = 0;
	let inStr2 = false;
	for (let i = 0; i <= inner.length; i++) {
		const ch = i < inner.length ? (inner[i] as string) : ",";
		const atEnd = i === inner.length;
		if (inStr2) {
			if (ch === '"' && inner[i - 1] !== "\\") inStr2 = false;
			continue;
		}
		if (ch === '"') {
			inStr2 = true;
			continue;
		}
		if (ch === "(") depth2++;
		else if (ch === ")") depth2--;
		if ((ch === "," && depth2 === 0) || atEnd) {
			const arg = inner.slice(start, i).trim();
			if (arg.length > 0 || !atEnd || args.length > 0) args.push(arg);
			start = i + 1;
		}
	}
	if (inner.trim().length === 0) return { name, args: [] };
	return { name, args };
}

function parseTypeDecl(tokens: string[], stmt: RawStatement, diagnostics: TeParseDiagnostic[]): TypeDecl | null {
	if (tokens.length < 2) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `type declaration missing name: '${truncate(stmt.text)}'`,
		});
		return null;
	}
	const name = tokens[1] as string;
	if (!IDENT_RE.test(name)) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `invalid type name '${name}': '${truncate(stmt.text)}'`,
		});
		return null;
	}
	const attributes: string[] = [];
	let i = 2;
	while (i < tokens.length) {
		if (tokens[i] !== ",") {
			diagnostics.push({
				severity: "warning",
				line: stmt.line,
				message: `expected ',' before attribute in type declaration: '${truncate(stmt.text)}'`,
			});
			break;
		}
		i++;
		if (i >= tokens.length) {
			diagnostics.push({
				severity: "warning",
				line: stmt.line,
				message: `trailing ',' in type declaration: '${truncate(stmt.text)}'`,
			});
			break;
		}
		const attr = tokens[i] as string;
		if (!IDENT_RE.test(attr)) {
			diagnostics.push({
				severity: "warning",
				line: stmt.line,
				message: `invalid attribute '${attr}' in type declaration: '${truncate(stmt.text)}'`,
			});
			break;
		}
		attributes.push(attr);
		i++;
	}
	return { kind: "type", name, attributes, line: stmt.line };
}

function parseAttributeDecl(
	tokens: string[],
	stmt: RawStatement,
	diagnostics: TeParseDiagnostic[],
): AttributeDecl | null {
	if (tokens.length < 2) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `attribute declaration missing name: '${truncate(stmt.text)}'`,
		});
		return null;
	}
	const name = tokens[1] as string;
	if (!IDENT_RE.test(name)) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `invalid attribute name '${name}': '${truncate(stmt.text)}'`,
		});
		return null;
	}
	if (tokens.length > 2) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `unexpected tokens after attribute name: '${truncate(stmt.text)}'`,
		});
	}
	return { kind: "attribute", name, line: stmt.line };
}

function parseTypeAttributeAssoc(
	tokens: string[],
	stmt: RawStatement,
	diagnostics: TeParseDiagnostic[],
): TypeAttributeAssoc | null {
	if (tokens.length < 3) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `typeattribute requires a type and at least one attribute: '${truncate(stmt.text)}'`,
		});
		return null;
	}
	const type = tokens[1] as string;
	if (!IDENT_RE.test(type)) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `invalid type '${type}' in typeattribute: '${truncate(stmt.text)}'`,
		});
		return null;
	}
	const attributes = tokens.slice(2).filter(t => t !== ",");
	for (const attr of attributes) {
		if (!IDENT_RE.test(attr)) {
			diagnostics.push({
				severity: "warning",
				line: stmt.line,
				message: `invalid attribute '${attr}' in typeattribute: '${truncate(stmt.text)}'`,
			});
			return null;
		}
	}
	return { kind: "typeattribute", type, attributes, line: stmt.line };
}

function parseTypeTransition(
	tokens: string[],
	stmt: RawStatement,
	diagnostics: TeParseDiagnostic[],
): TypeTransition | null {
	const flat: string[] = [];
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i] as string;
		const colonIdx = tok.indexOf(":");
		if (colonIdx === -1 || tok.startsWith("{") || tok.startsWith('"')) {
			flat.push(tok);
			continue;
		}
		if (colonIdx > 0) flat.push(tok.slice(0, colonIdx));
		flat.push(":");
		if (colonIdx + 1 < tok.length) flat.push(tok.slice(colonIdx + 1));
	}
	if (flat.length < 5) {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `malformed type_transition: '${truncate(stmt.text)}'`,
		});
		return null;
	}
	const scontext = flat[0] as string;
	const tcontext = flat[1] as string;
	if (flat[2] !== ":") {
		diagnostics.push({
			severity: "warning",
			line: stmt.line,
			message: `type_transition missing ':' before class: '${truncate(stmt.text)}'`,
		});
		return null;
	}
	const tclass = parseClass(flat[3] as string);
	const newType = flat[4] as string;
	let filename: string | undefined;
	if (flat.length >= 6) {
		const last = flat[5] as string;
		if (last.startsWith('"') && last.endsWith('"') && last.length >= 2) {
			filename = last.slice(1, -1);
		} else {
			diagnostics.push({
				severity: "warning",
				line: stmt.line,
				message: `unexpected trailing token in type_transition: '${truncate(stmt.text)}'`,
			});
		}
	}
	return {
		kind: "type_transition",
		scontext,
		tcontext,
		tclass,
		newType,
		...(filename !== undefined ? { filename } : {}),
		line: stmt.line,
	};
}

/**
 * Parse an AOSP `.te` file into a list of recognised statements. Pure:
 * input string in, AST out, no I/O. Diagnostics describe malformed
 * statements (parse errors are non-fatal — the parser keeps going).
 */
export function parseTe(text: string): TeParseResult {
	const stripped = stripBlockComments(text);
	const { statements, diagnostics } = splitStatements(stripped);
	const rules: TeRule[] = [];

	for (const stmt of statements) {
		const tokens = tokeniseStatement(stmt.text);
		if (tokens.length === 0) continue;
		const head = tokens[0] as string;

		if (head === "type") {
			const rule = parseTypeDecl(tokens, stmt, diagnostics);
			if (rule) rules.push(rule);
			continue;
		}

		if (head === "attribute") {
			const rule = parseAttributeDecl(tokens, stmt, diagnostics);
			if (rule) rules.push(rule);
			continue;
		}

		if (head === "typeattribute") {
			const rule = parseTypeAttributeAssoc(tokens, stmt, diagnostics);
			if (rule) rules.push(rule);
			continue;
		}

		if (head === "allow" || head === "neverallow" || head === "dontaudit") {
			const tail = parseAvRuleTail(tokens, 1, stmt, head, diagnostics);
			if (!tail) {
				diagnostics.push({
					severity: "warning",
					line: stmt.line,
					message: `malformed ${head} rule: '${truncate(stmt.text)}'`,
				});
				continue;
			}
			rules.push({
				kind: head,
				scontext: tail.scontext,
				tcontext: tail.tcontext,
				tclass: tail.tclass,
				permissions: tail.permissions,
				line: stmt.line,
			} as AllowRule | NeverallowRule | DontauditRule);
			continue;
		}

		if (head === "type_transition") {
			const rule = parseTypeTransition(tokens, stmt, diagnostics);
			if (rule) rules.push(rule);
			continue;
		}

		if (STATEMENT_KEYWORDS.has(head)) continue;

		const macro = parseMacroCall(stmt.text);
		if (macro) {
			rules.push({
				kind: "macro_call",
				name: macro.name,
				args: macro.args,
				line: stmt.line,
			});
			continue;
		}

		if (IDENT_RE.test(head)) {
			diagnostics.push({
				severity: "warning",
				line: stmt.line,
				message: `unrecognised statement: '${truncate(stmt.text)}'`,
			});
		}
	}

	return { rules, diagnostics };
}
