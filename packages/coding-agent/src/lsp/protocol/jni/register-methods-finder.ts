/**
 * Find `JNINativeMethod` array entries in C++ source.
 *
 * AOSP / Android framework JNI is registered two ways:
 *
 *   1. Static: `JNIEXPORT <ret> JNICALL Java_<mangled-name>(...)` — name
 *      matching done via `name-mangling.ts`. Pure name lookup.
 *
 *   2. Dynamic: a `JNINativeMethod` array passed to `RegisterNatives`,
 *      e.g.
 *
 *          static const JNINativeMethod gMethods[] = {
 *            { "nativeCreate",       "(Ljava/lang/String;)J", (void*) android_view_SurfaceControl_nativeCreate },
 *            { "nativeRelease",      "(J)V",                  (void*) android_view_SurfaceControl_nativeRelease },
 *          };
 *
 *      Each row is `{ "<javaName>", "<jvmSignature>", <c++Function> }`.
 *      We capture every row of every matching array we can find.
 *
 * Pure function: string → typed sites. No I/O.
 */

export interface JniNativeMethodRow {
	/** Java-side method name as it appears in the table's first string. */
	javaName: string;
	/** JVM type descriptor as it appears in the second string. */
	signature: string;
	/** C++ function expression (cast through `(void*)` if present). */
	cppFunction: string;
	/** 1-based line of the row's opening `{`. */
	line: number;
	/** 1-based col of the row's opening `{`. */
	col: number;
}

export interface JniNativeMethodTable {
	/** Variable name, e.g. `gMethods`. Empty when anonymous. */
	variable: string;
	/** 1-based line of the array opener. */
	line: number;
	/** 1-based col of the array opener. */
	col: number;
	rows: JniNativeMethodRow[];
}

export interface JniRegisterMethodsResult {
	tables: JniNativeMethodTable[];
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
 * quoted strings and nested braces. Returns the index *after* the
 * closing `}` or -1 if unterminated.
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

/**
 * Pull a leading C-style string literal from `s` starting at `from`.
 * Returns `{ value, end }` where `end` is the offset just past the
 * closing quote, or null if no literal is at that position (after
 * leading whitespace).
 */
function takeStringLiteral(s: string, from: number): { value: string; end: number } | null {
	let i = from;
	while (i < s.length && /\s/.test(s[i] ?? "")) i++;
	if (s[i] !== '"') return null;
	i++;
	let out = "";
	while (i < s.length && s[i] !== '"') {
		if (s[i] === "\\" && i + 1 < s.length) {
			// Preserve the next char as-is — we don't try to interpret
			// escape sequences for matching purposes.
			out += s[i + 1]!;
			i += 2;
			continue;
		}
		out += s[i]!;
		i++;
	}
	if (s[i] !== '"') return null;
	return { value: out, end: i + 1 };
}

/**
 * Take the trailing free-form expression (the C++ function pointer
 * cell). We accept anything up to the next `,` or `}` at brace-depth
 * 0, trimming leading whitespace and a `(void*)` / `(jboolean)` /
 * similar cast. Pure assembler — we don't validate it as a real C++
 * expression.
 */
function takeFunctionExpr(s: string, from: number): { value: string; end: number } | null {
	let i = from;
	while (i < s.length && /\s/.test(s[i] ?? "")) i++;
	let depth = 0;
	const start = i;
	while (i < s.length) {
		const ch = s[i];
		if (ch === "(") depth++;
		else if (ch === ")") depth--;
		else if (depth === 0 && (ch === "," || ch === "}")) break;
		i++;
	}
	if (i === start) return null;
	return { value: s.slice(start, i).trim(), end: i };
}

/**
 * Parse the body of a single `JNINativeMethod` row — the text between
 * `{` and `}`. Returns null if the row doesn't fit the
 * `{ "name", "sig", cppFunc }` shape.
 */
function parseRowBody(body: string): { javaName: string; signature: string; cppFunction: string } | null {
	const javaHit = takeStringLiteral(body, 0);
	if (!javaHit) return null;
	let i = javaHit.end;
	while (i < body.length && /\s/.test(body[i] ?? "")) i++;
	if (body[i] !== ",") return null;
	i++;
	const sigHit = takeStringLiteral(body, i);
	if (!sigHit) return null;
	i = sigHit.end;
	while (i < body.length && /\s/.test(body[i] ?? "")) i++;
	if (body[i] !== ",") return null;
	i++;
	const fnHit = takeFunctionExpr(body, i);
	if (!fnHit) return null;
	return {
		javaName: javaHit.value,
		signature: sigHit.value,
		cppFunction: fnHit.value,
	};
}

/**
 * Scan a C++ source for `JNINativeMethod` table declarations and
 * extract their rows.
 *
 * Recognised shape:
 *
 *     JNINativeMethod <var>[] = { {…}, {…}, … };
 *     static const JNINativeMethod <var>[] = { … };
 *     const JNINativeMethod <var>[] = { … };
 *     JNINativeMethod <var>[N] = { … };          (sized arrays)
 *
 * The matcher anchors on `JNINativeMethod` (the canonical type name)
 * followed by an identifier and an `[`. We don't try to parse the
 * full C++ declarator.
 */
export function findJniRegisterMethods(text: string): JniRegisterMethodsResult {
	const tables: JniNativeMethodTable[] = [];
	const re = /\bJNINativeMethod\s+([A-Za-z_]\w*)\s*\[[^\]]*\]\s*(?:=\s*)?\{/g;
	let match: RegExpExecArray | null;
	// biome-ignore lint/suspicious/noAssignInExpressions: classic regex exec loop
	while ((match = re.exec(text)) !== null) {
		const variable = match[1] ?? "";
		const openBraceIdx = match.index + match[0].length - 1;
		const closeIdx = endOfBrace(text, openBraceIdx);
		if (closeIdx < 0) continue;
		const tableBody = text.slice(openBraceIdx + 1, closeIdx - 1);

		const rows: JniNativeMethodRow[] = [];
		let cursor = 0;
		while (cursor < tableBody.length) {
			const next = tableBody.indexOf("{", cursor);
			if (next < 0) break;
			const rowOpen = openBraceIdx + 1 + next;
			const rowClose = endOfBrace(text, rowOpen);
			if (rowClose < 0) break;
			const innerStart = rowOpen + 1;
			const innerEnd = rowClose - 1;
			const inner = text.slice(innerStart, innerEnd);
			const parsed = parseRowBody(inner);
			if (parsed) {
				const { line, col } = lineColAt(text, rowOpen);
				rows.push({ ...parsed, line, col });
			}
			cursor = rowClose - openBraceIdx - 1;
		}

		const { line, col } = lineColAt(text, openBraceIdx);
		tables.push({ variable, line, col, rows });
		re.lastIndex = closeIdx;
	}
	return { tables };
}
