/**
 * HIDL parser for `.hal` files.
 *
 * Scope (just enough for navigation):
 *   - `package <fqn>@<major>.<minor>;`
 *   - `import …;` (kept raw — we don't resolve cross-package types yet)
 *   - `interface <Name> [extends @<v>::<Other> | <fqn>@<v>::<Other>] { … };`
 *     — body recognised as a series of methods
 *   - method declarations: `<name>(<args>) [generates (<retvals>)];`
 *
 * Skip-with-diagnostic: structs, enums, typedefs (HIDL allows these at
 * top level, but they're not in the navigation surface).
 *
 * Pure function: string → typed AST. No I/O.
 *
 * Real samples we accept (verbatim from `hardware/interfaces/`):
 *
 *   package android.hardware.memtrack@1.0;
 *   interface IMemtrack {
 *     getMemory(int32_t pid, MemtrackType type)
 *             generates (MemtrackStatus retval, vec<MemtrackRecord> records);
 *   };
 *
 *   package android.hardware.graphics.composer@2.2;
 *   import @2.1::IComposer;
 *   interface IComposer extends @2.1::IComposer {};
 */

export interface HidlPackage {
	/** Dotted FQN portion (no version). E.g. `android.hardware.memtrack`. */
	name: string;
	/** Major version. */
	major: number;
	/** Minor version. */
	minor: number;
	/** Combined `<name>@<major>.<minor>` for matching. */
	fqn: string;
}

export interface HidlImport {
	/** Raw `import …;` text minus leading keyword and trailing `;`. */
	raw: string;
	line: number;
}

export interface HidlMethod {
	name: string;
	/** Full args list as raw source text (between the parens). */
	argsRaw: string;
	/** Full generates(...) clause text, or null when absent. */
	generatesRaw: string | null;
	line: number;
	col: number;
}

export interface HidlExtends {
	/** Versioned FQN of the parent interface — `@2.1::IComposer` or `android.foo@1.0::IBar`. */
	raw: string;
	/** Just the parent's short name (`IComposer`). */
	shortName: string;
	/** Parent's package version when explicit, e.g. `2.1`. */
	version?: string;
}

export interface HidlInterface {
	name: string;
	/** `<package.fqn>@<v>::<name>`. */
	fqn: string;
	extends: HidlExtends | null;
	methods: HidlMethod[];
	line: number;
	col: number;
}

export interface HidlParseDiagnostic {
	severity: "warning" | "error";
	line: number;
	message: string;
}

export interface HidlFile {
	path?: string;
	package: HidlPackage | null;
	imports: HidlImport[];
	interfaces: HidlInterface[];
	diagnostics: HidlParseDiagnostic[];
}

/** Strip C/C++-style comments while preserving line breaks for line accounting. */
function stripComments(text: string): string {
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
		} else if (ch === "/" && next === "*") {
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
		} else {
			out += ch ?? "";
			i++;
		}
	}
	return out;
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

/**
 * Walk braces from an opening `{` to its matching close, respecting
 * quoted strings and nested braces. Returns the index *after* the close
 * or -1 if unterminated.
 */
function endOfBrace(text: string, openIdx: number): number {
	let depth = 0;
	let i = openIdx;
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
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i + 1;
		}
		i++;
	}
	return -1;
}

/** Walk parens like braces. Returns index past matching `)`. */
function endOfParen(text: string, openIdx: number): number {
	let depth = 0;
	let i = openIdx;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) return i + 1;
		}
		i++;
	}
	return -1;
}

const PACKAGE_RE = /\bpackage\s+([A-Za-z_][\w.]*)\s*@\s*(\d+)\s*\.\s*(\d+)\s*;/;
const IMPORT_RE = /\bimport\s+([^;]+);/g;
const INTERFACE_RE = /\binterface\s+([A-Za-z_]\w*)(?:\s+extends\s+([^{]+?))?\s*\{/g;

export function parseHidl(text: string, path?: string): HidlFile {
	const stripped = stripComments(text);
	const file: HidlFile = {
		path,
		package: null,
		imports: [],
		interfaces: [],
		diagnostics: [],
	};

	const pkgMatch = PACKAGE_RE.exec(stripped);
	if (pkgMatch) {
		const name = pkgMatch[1]!;
		const major = parseInt(pkgMatch[2]!, 10);
		const minor = parseInt(pkgMatch[3]!, 10);
		file.package = { name, major, minor, fqn: `${name}@${major}.${minor}` };
	}

	IMPORT_RE.lastIndex = 0;
	let importMatch: RegExpExecArray | null;
	// biome-ignore lint/suspicious/noAssignInExpressions: classic regex exec loop
	while ((importMatch = IMPORT_RE.exec(stripped)) !== null) {
		const { line } = lineColAt(stripped, importMatch.index);
		file.imports.push({ raw: importMatch[1]!.trim(), line });
	}

	INTERFACE_RE.lastIndex = 0;
	let ifaceMatch: RegExpExecArray | null;
	// biome-ignore lint/suspicious/noAssignInExpressions: classic regex exec loop
	while ((ifaceMatch = INTERFACE_RE.exec(stripped)) !== null) {
		const startIdx = ifaceMatch.index;
		const openBraceIdx = startIdx + ifaceMatch[0].length - 1;
		const closeIdx = endOfBrace(stripped, openBraceIdx);
		if (closeIdx < 0) {
			const { line } = lineColAt(stripped, startIdx);
			file.diagnostics.push({
				severity: "warning",
				line,
				message: `interface '${ifaceMatch[1]}' is missing a closing brace`,
			});
			INTERFACE_RE.lastIndex = openBraceIdx + 1;
			continue;
		}
		const name = ifaceMatch[1]!;
		const extendsRaw = ifaceMatch[2]?.trim();
		const extendsParsed = extendsRaw ? parseExtends(extendsRaw) : null;
		const { line, col } = lineColAt(stripped, startIdx);
		const fqn = file.package ? `${file.package.fqn}::${name}` : name;
		const body = stripped.slice(openBraceIdx + 1, closeIdx - 1);
		const methods = parseMethods(body, openBraceIdx + 1, stripped);
		file.interfaces.push({
			name,
			fqn,
			extends: extendsParsed,
			methods,
			line,
			col,
		});
		INTERFACE_RE.lastIndex = closeIdx;
	}

	return file;
}

function parseExtends(raw: string): HidlExtends {
	// Cases:
	//   `@2.1::IComposer`           — same package, explicit version
	//   `android.foo@1.0::IBar`     — different package
	//   `IComposer`                 — bare (no version) — accepted by HIDL when
	//                                 the package itself implies the version
	const versionedMatch = /^(?:[\w.]+)?@(\d+\.\d+)::([A-Za-z_]\w*)/.exec(raw);
	if (versionedMatch) {
		return {
			raw,
			shortName: versionedMatch[2]!,
			version: versionedMatch[1]!,
		};
	}
	return { raw, shortName: raw.split("::").pop()!.trim() };
}

const METHOD_OPEN_RE = /([A-Za-z_]\w*)\s*\(/g;

/**
 * Parse method declarations within an interface body. Each method is
 * `<name>(<args>)` optionally followed by `generates (<retvals>)` and
 * a terminating `;`. We scan for an identifier-followed-by-`(` and use
 * the brace/paren walker to find balanced spans.
 */
function parseMethods(body: string, bodyOffset: number, fullText: string): HidlMethod[] {
	const methods: HidlMethod[] = [];
	METHOD_OPEN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	// biome-ignore lint/suspicious/noAssignInExpressions: classic regex exec loop
	while ((match = METHOD_OPEN_RE.exec(body)) !== null) {
		const name = match[1]!;
		if (HIDL_KEYWORDS.has(name)) {
			// `enum`, `struct`, `typedef`, `import`, `oneway`, `vec`, … — skip.
			continue;
		}
		const openParenIdx = bodyOffset + match.index + match[0].length - 1;
		const argsCloseIdx = endOfParen(fullText, openParenIdx);
		if (argsCloseIdx < 0) continue;
		const argsRaw = fullText.slice(openParenIdx + 1, argsCloseIdx - 1).trim();

		// Optional `generates (...)` clause.
		let cursor = argsCloseIdx;
		while (cursor < fullText.length && /\s/.test(fullText[cursor]!)) cursor++;
		let generatesRaw: string | null = null;
		if (fullText.slice(cursor, cursor + "generates".length) === "generates") {
			let genIdx = cursor + "generates".length;
			while (genIdx < fullText.length && /\s/.test(fullText[genIdx]!)) genIdx++;
			if (fullText[genIdx] === "(") {
				const genCloseIdx = endOfParen(fullText, genIdx);
				if (genCloseIdx > 0) {
					generatesRaw = fullText.slice(genIdx + 1, genCloseIdx - 1).trim();
					cursor = genCloseIdx;
				}
			}
		}
		// Method must terminate in `;` for v0.1 — anything else is suspicious.
		while (cursor < fullText.length && /\s/.test(fullText[cursor]!)) cursor++;
		if (fullText[cursor] !== ";") {
			// Skip; not a real method declaration.
			METHOD_OPEN_RE.lastIndex = argsCloseIdx - bodyOffset;
			continue;
		}
		const { line, col } = lineColAt(fullText, bodyOffset + match.index);
		methods.push({ name, argsRaw, generatesRaw, line, col });
		METHOD_OPEN_RE.lastIndex = cursor + 1 - bodyOffset;
	}
	return methods;
}

const HIDL_KEYWORDS = new Set([
	"package",
	"import",
	"interface",
	"extends",
	"generates",
	"oneway",
	"enum",
	"struct",
	"typedef",
	"union",
	"vec",
	"bitfield",
	"safe_union",
	"ref",
]);
