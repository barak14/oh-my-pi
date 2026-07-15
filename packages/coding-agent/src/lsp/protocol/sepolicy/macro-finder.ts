/**
 * `te_macros` macro finder — locate AOSP M4 `define(\`name', \`body')`
 * openers in SELinux `te_macros` files and extract surface-level
 * permission shapes.
 *
 * Scope is intentionally narrow:
 *   - We only locate macro **definitions** and pull out
 *     `(name, body, line, permissionShape)`.
 *   - The body stays opaque — we do **not** expand `$1`/`$2` arguments,
 *     resolve nested macro calls, evaluate `ifdef`/`ifelse`, or run M4.
 *   - `permissionShape` is a heuristic: literal `<class> { perm1 perm2 }`
 *     patterns visible at the surface of the body. Bodies containing `$`
 *     (M4 args) or `-` (set subtraction) are conservatively rejected —
 *     surfacing the wrong macro suggestion is worse than surfacing none.
 *
 * Quoting: M4 quotes with backtick-open / single-quote-close (`...'). We
 * track quote nesting so a `'` inside a nested `\`...'` does not close
 * the outer body prematurely. We also balance parentheses so a nested
 * `define(...)` inside a body cannot detach the outer parser.
 *
 * Pure function: string → typed AST. No I/O.
 */

import type { MacroDefinition, MacroFinderDiagnostic, MacroFinderResult, MacroPermissionShape } from "./types";

export type {
	MacroDefinition,
	MacroFinderDiagnostic,
	MacroFinderResult,
	MacroPermissionShape,
} from "./types";

/**
 * Strip `dnl <…to end of line>` and `#`-style line comments from a
 * single line. Used as a pre-pass before scanning for `define(`
 * openers; macro bodies are taken from the **original** text so
 * comments inside bodies stay intact.
 */
function stripLineCommentsForOpenerScan(line: string): string {
	let out = line;
	const dnlIdx = out.search(/(^|\s)dnl(\s|$)/);
	if (dnlIdx !== -1) out = out.slice(0, dnlIdx);
	const hashIdx = out.indexOf("#");
	if (hashIdx !== -1) out = out.slice(0, hashIdx);
	return out;
}

/**
 * Read an M4 quoted argument starting at `text[start]`, where
 * `text[start]` must be the opening backtick. Returns the content
 * between the outer quotes (excluding the outer pair) plus the index
 * just past the closing `'`. Tracks nested `\`...'` so the inner `'`
 * does not terminate early.
 */
function readQuoted(text: string, start: number): { content: string; end: number } | null {
	if (text[start] !== "`") return null;
	let depth = 1;
	let i = start + 1;
	const contentStart = i;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "`") {
			depth++;
			i++;
			continue;
		}
		if (ch === "'") {
			depth--;
			if (depth === 0) {
				return { content: text.slice(contentStart, i), end: i + 1 };
			}
			i++;
			continue;
		}
		i++;
	}
	return null;
}

function skipWs(text: string, i: number): number {
	while (i < text.length && /\s/.test(text[i] as string)) i++;
	return i;
}

/**
 * Pull literal `<tclass> { perm1 perm2 }` patterns out of a macro body.
 *
 * We only match when the brace group is preceded (with optional
 * whitespace) by a `:<class>` segment — that's the SELinux shape. This
 * avoids false positives on type-attribute set syntax
 * (`{ appdomain -system_app }`) and on neverallow source/target sets.
 *
 * Brace bodies containing `$` (M4 arguments) or `-` (set subtraction)
 * are conservatively REJECTED so the analyzer's "Likely Macro" facet
 * doesn't surface garbage.
 */
function extractPermissionShape(body: string): MacroPermissionShape[] {
	const shapes: MacroPermissionShape[] = [];
	const re = /:([A-Za-z_][A-Za-z0-9_]*)\s*\{\s*([^}]+?)\s*\}/g;
	let m: RegExpExecArray | null = re.exec(body);
	while (m !== null) {
		const tclass = m[1] as string;
		const inner = (m[2] as string).trim();
		if (inner.length === 0) {
			m = re.exec(body);
			continue;
		}
		// Reject `$` (M4 arg) or `-` (set subtraction): surfacing the wrong
		// macro suggestion is worse than surfacing none.
		if (/[$-]/.test(inner)) {
			m = re.exec(body);
			continue;
		}
		const permissions = inner.split(/\s+/).filter(p => p.length > 0);
		if (permissions.length > 0) shapes.push({ tclass, permissions });
		m = re.exec(body);
	}
	return shapes;
}

/**
 * Read the unquoted tail of a `define()` argument starting at `i` until
 * the matching `)` that closes the surrounding `define(`. Tracks paren
 * depth and M4 quote depth. Used for the rare `define(\`name', expr)`
 * shape where the body is a bare expression.
 */
function readUnquotedTail(text: string, start: number): { content: string; end: number } | null {
	let parenDepth = 1;
	let quoteDepth = 0;
	let i = start;
	const contentStart = i;
	while (i < text.length) {
		const ch = text[i] as string;
		if (quoteDepth > 0) {
			if (ch === "`") quoteDepth++;
			else if (ch === "'") quoteDepth--;
			i++;
			continue;
		}
		if (ch === "`") {
			quoteDepth++;
			i++;
			continue;
		}
		if (ch === "(") {
			parenDepth++;
			i++;
			continue;
		}
		if (ch === ")") {
			parenDepth--;
			if (parenDepth === 0) {
				return { content: text.slice(contentStart, i).trim(), end: i + 1 };
			}
			i++;
			continue;
		}
		i++;
	}
	return null;
}

/**
 * Find every `define(\`name', \`body')` opener in the file and return the
 * extracted definitions plus any diagnostics.
 */
export function findMacros(text: string): MacroFinderResult {
	const macros: MacroDefinition[] = [];
	const diagnostics: MacroFinderDiagnostic[] = [];

	const lineStarts: number[] = [0];
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\n") lineStarts.push(i + 1);
	}
	const lineOf = (offset: number): number => {
		let lo = 0;
		let hi = lineStarts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >>> 1;
			if ((lineStarts[mid] as number) <= offset) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};

	// Pre-strip line comments line-by-line so a `# define(...)` in a comment
	// doesn't get picked up. Replace stripped chars with spaces so offsets
	// still line up with the original text.
	const cleaned: string[] = [];
	for (let i = 0; i < text.length; ) {
		const nl = text.indexOf("\n", i);
		const lineEnd = nl === -1 ? text.length : nl;
		const line = text.slice(i, lineEnd);
		const stripped = stripLineCommentsForOpenerScan(line);
		cleaned.push(stripped);
		if (stripped.length < line.length) {
			cleaned.push(" ".repeat(line.length - stripped.length));
		}
		if (nl !== -1) cleaned.push("\n");
		i = nl === -1 ? text.length : nl + 1;
	}
	const scan = cleaned.join("");

	const openerRe = /\bdefine\s*\(/g;
	let opener: RegExpExecArray | null = openerRe.exec(scan);
	while (opener !== null) {
		const openerOffset = opener.index;
		const afterParen = openerOffset + opener[0].length;

		let cursor = skipWs(text, afterParen);
		if (text[cursor] !== "`") {
			diagnostics.push({
				severity: "warning",
				line: lineOf(openerOffset),
				message: "define() opener without quoted name argument",
			});
			opener = openerRe.exec(scan);
			continue;
		}
		const nameRead = readQuoted(text, cursor);
		if (!nameRead) {
			diagnostics.push({
				severity: "error",
				line: lineOf(cursor),
				message: "unbalanced M4 quote in define() name",
			});
			break;
		}
		const name = nameRead.content.trim();
		if (name.length === 0) {
			diagnostics.push({
				severity: "warning",
				line: lineOf(openerOffset),
				message: "define() with empty name argument",
			});
			openerRe.lastIndex = nameRead.end;
			opener = openerRe.exec(scan);
			continue;
		}

		cursor = skipWs(text, nameRead.end);
		if (text[cursor] !== ",") {
			macros.push({
				name,
				body: "",
				line: lineOf(openerOffset),
				permissionShape: [],
			});
			openerRe.lastIndex = nameRead.end;
			opener = openerRe.exec(scan);
			continue;
		}
		cursor++;
		cursor = skipWs(text, cursor);

		let body = "";
		if (text[cursor] === "`") {
			const bodyRead = readQuoted(text, cursor);
			if (!bodyRead) {
				diagnostics.push({
					severity: "error",
					line: lineOf(cursor),
					message: `unbalanced M4 quote in define() body for '${name}'`,
				});
				break;
			}
			body = bodyRead.content;
			cursor = bodyRead.end;
		} else {
			const captured = readUnquotedTail(text, cursor);
			if (!captured) {
				diagnostics.push({
					severity: "error",
					line: lineOf(cursor),
					message: `unable to find end of define() body for '${name}'`,
				});
				break;
			}
			body = captured.content;
			cursor = captured.end;
		}

		macros.push({
			name,
			body,
			line: lineOf(openerOffset),
			permissionShape: extractPermissionShape(body),
		});

		openerRe.lastIndex = cursor;
		opener = openerRe.exec(scan);
	}

	return { macros, diagnostics };
}
