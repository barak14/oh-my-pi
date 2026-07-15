/**
 * JNI name mangling — Java FQN.method → C++ `Java_…` export name (and back).
 *
 * Spec reference: JNI Specification §11.3 ("Resolving Native Method Names").
 * The mangling rules — terse summary:
 *
 *   - Prefix: `Java_`
 *   - Replace `.` (package separator) with `_`.
 *   - Replace `$` (inner-class separator) with `_00024`.
 *   - Replace `_` (literal underscore in any identifier) with `_1`.
 *   - Replace `;` with `_2`.
 *   - Replace `[` with `_3`.
 *   - Any other character outside ASCII 0-9 / a-z / A-Z gets the
 *     `_0XXXX` form, where XXXX is the lowercase hex of the codepoint.
 *
 * Overloaded methods get a long-form name with `__` plus the mangled
 * argument types appended. This module produces both the short form and the
 * long-form *template*; we don't try to resolve the actual signature —
 * the caller (or grep) does the matching.
 *
 * Pure functions: no I/O, no side effects.
 */

/**
 * Forward-mangle a single Java identifier or path component (package
 * segment, simple class name, method name). Internal helper — most
 * callers want `javaToJniName`.
 */
export function mangleIdentifier(s: string): string {
	let out = "";
	for (const ch of s) {
		const code = ch.codePointAt(0)!;
		if (
			(code >= 0x30 && code <= 0x39) || // 0-9
			(code >= 0x41 && code <= 0x5a) || // A-Z
			(code >= 0x61 && code <= 0x7a) // a-z
		) {
			out += ch;
			continue;
		}
		if (ch === "_") {
			out += "_1";
			continue;
		}
		if (ch === ";") {
			out += "_2";
			continue;
		}
		if (ch === "[") {
			out += "_3";
			continue;
		}
		if (ch === "$") {
			out += "_00024";
			continue;
		}
		// Any other character → `_0XXXX` lowercase-hex codepoint, 4 chars
		// for BMP. Supplementary-plane chars produce surrogate pairs in JS
		// strings; codePointAt above already returns the full point, so
		// pad to at least 4. JNI uses 4 in practice.
		out += `_0${code.toString(16).toLowerCase().padStart(4, "0")}`;
	}
	return out;
}

/**
 * Mangle a fully-qualified class name + method into the canonical JNI
 * short-form export name.
 *
 * Inputs:
 *   - `classFqn`: `android.view.SurfaceControl` or `com.foo.Outer$Inner`
 *   - `methodName`: `nativeCreate` (no signature suffix)
 *
 * Output: `Java_android_view_SurfaceControl_nativeCreate`,
 *         `Java_com_foo_Outer_00024Inner_nativeCreate`
 */
export function javaToJniName(classFqn: string, methodName: string): string {
	// The ENTIRE qualified path is run through identifier mangling EXCEPT
	// for the `.` that separates package segments — the `.` itself isn't
	// an identifier char in Java, but the JNI rule is "replace `.` with
	// `_` after any per-character mangling has been applied to each
	// identifier". Mangling each segment then joining with `_` produces
	// the exact spec output.
	const parts = classFqn.split(".").map(mangleIdentifier);
	const mangledMethod = mangleIdentifier(methodName);
	return `Java_${parts.join("_")}_${mangledMethod}`;
}

/**
 * Build the long-form JNI name (overload-disambiguated) by appending
 * the mangled signature suffix to the short form. Callers typically
 * supply this suffix themselves — our helper is just the assembly.
 *
 * Example: `Java_…_method__II` for a method with two `int` args.
 *
 * The signature mangling rules are the same identifier rules applied
 * to the JVM type descriptor minus the trailing return type:
 *   `()V`        → `__`
 *   `(II)V`      → `__II`
 *   `(Ljava/lang/String;)V` → `__Ljava_lang_String_2`
 *   `([B)V`      → `___3B`
 */
export function appendOverloadSuffix(shortName: string, mangledArgs: string): string {
	return `${shortName}__${mangledArgs}`;
}

/**
 * Mangle the argument-list portion of a JVM method signature into the
 * suffix that follows `__` in the long-form JNI name. The input is the
 * JVM signature *between* the parens, e.g. `II` for `(II)V`.
 *
 * Identifier rules apply: `;` → `_2`, `[` → `_3`. JNI spec calls out
 * `/` (the JVM type-descriptor's package separator) → `_` specially;
 * we preserve that.
 */
export function mangleSignatureArgs(args: string): string {
	let out = "";
	for (const ch of args) {
		if (ch === "/") {
			out += "_";
			continue;
		}
		out += mangleIdentifier(ch);
	}
	return out;
}

/**
 * Best-effort reverse: given a `Java_…` JNI export name, propose a
 * Java FQN + method name. Reverse mangling is structurally ambiguous
 * — `Java_a_b_c` could be `package=a, class=b, method=c` or
 * `package=a.b, class=c, method=…`. We can't tell from the name alone.
 *
 * The result therefore returns an *array of candidates*, one per legal
 * split point, ordered most-likely-first. The caller picks via context
 * (e.g. existing Java sources in the workspace).
 */
export interface JniNameSplit {
	classFqn: string;
	methodName: string;
}

export function parseJniName(jniName: string): JniNameSplit[] {
	if (!jniName.startsWith("Java_")) return [];
	const body = jniName.slice("Java_".length);
	// Strip a long-form `__<args>` suffix if present. The `__` is
	// unambiguous (JNI never produces `__` from identifier mangling).
	const longFormIdx = body.indexOf("__");
	const head = longFormIdx === -1 ? body : body.slice(0, longFormIdx);

	// Replace the unambiguous escape sequences first so identifier
	// boundaries (true `_` package separators) become unambiguous.
	const decoded = decodeEscapes(head);
	if (decoded === null) return [];

	// Now split on `|` — `decodeEscapes` rewrites un-escaped `_` chars
	// (the real boundaries) to that marker, leaving real underscores
	// (from `_1`) intact. The last segment is the method name; everything
	// before is the dotted class FQN.
	const parts = decoded.split("|");
	if (parts.length < 2) return [];

	// Every split-point is a legal candidate. Most-likely-first: prefer
	// the split that yields the shortest method name (last `_` is
	// typically the method separator).
	const candidates: JniNameSplit[] = [];
	for (let i = 1; i < parts.length; i++) {
		const classFqn = parts.slice(0, i).join(".");
		const methodName = parts.slice(i).join(".");
		candidates.push({ classFqn, methodName });
	}
	candidates.reverse();
	return candidates;
}

/**
 * Decode the JNI escapes `_1`, `_2`, `_3`, `_00024`, `_0XXXX` back
 * into the original characters, AND mark true package/class/method
 * boundaries with `|` (a printable ASCII char that's never a valid
 * Java identifier character, so it can't collide with decoded
 * content). Returns null when the input contains an invalid escape.
 */
function decodeEscapes(s: string): string | null {
	let out = "";
	let i = 0;
	while (i < s.length) {
		const ch = s[i];
		if (ch === "_") {
			const next = s[i + 1];
			if (next === "1") {
				out += "_";
				i += 2;
				continue;
			}
			if (next === "2") {
				out += ";";
				i += 2;
				continue;
			}
			if (next === "3") {
				out += "[";
				i += 2;
				continue;
			}
			if (next === "0") {
				// `_0XXXX` four hex digits.
				const hex = s.slice(i + 2, i + 6);
				if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return null;
				out += String.fromCharCode(parseInt(hex, 16));
				i += 6;
				continue;
			}
			// Bare `_` is a true boundary marker.
			out += "|";
			i++;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}
