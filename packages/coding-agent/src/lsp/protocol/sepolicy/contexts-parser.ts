/**
 * AOSP `*_contexts` parsers — `file_contexts`, `service_contexts`,
 * `property_contexts`, `genfs_contexts`.
 *
 * All four formats are
 * flat, line-oriented tables that map a key (path-regex / service name /
 * property prefix / fstype+path-prefix) to a SELinux context. They share
 * enough structure that one module hosts the four parse functions plus
 * the `matchPathToContext` resolver.
 *
 * Conventions:
 *   - Pure string-in. No I/O, no throws — malformed lines surface as
 *     diagnostics, the parser keeps going.
 *   - `#` starts a comment to end-of-line. Blank lines skipped.
 *   - Each entry carries `line` (1-based) for citations.
 *   - Context strings (`u:object_r:<type>:s0[:cats]`) are pre-split into
 *     `{ user, role, type, level }` so consumers match on `type` directly.
 *
 * Out of scope:
 *   - M4 macro expansion in property/file contexts.
 *   - MLS levels beyond `s0` (we record `level` verbatim).
 *   - Multi-category dominance / range checks.
 *
 * Trust caveat for `matchPathToContext`: `pathRegex` patterns are taken
 * verbatim and compiled into JS RegExp. Catastrophic backtracking is
 * possible on adversarial patterns. Safe for AOSP-tree input you control;
 * do NOT pass user-supplied `file_contexts` content through this without
 * a regex linter or a time-bounded executor.
 */

import type {
	ContextParseDiagnostic,
	FileContextEntry,
	FileContextFileType,
	FileContextsParseResult,
	GenfsContextEntry,
	GenfsContextsParseResult,
	PropertyContextEntry,
	PropertyContextsParseResult,
	SecurityContext,
	ServiceContextEntry,
	ServiceContextsParseResult,
} from "./types";

export type {
	ContextParseDiagnostic,
	FileContextEntry,
	FileContextFileType,
	FileContextsParseResult,
	GenfsContextEntry,
	GenfsContextsParseResult,
	PropertyContextEntry,
	PropertyContextsParseResult,
	SecurityContext,
	ServiceContextEntry,
	ServiceContextsParseResult,
} from "./types";

const FILE_TYPE_FLAGS: Record<string, FileContextFileType> = {
	"-f": "file",
	"-d": "dir",
	"-c": "char",
	"-l": "symlink",
	"-p": "pipe",
	"-s": "sock",
	"-b": "block",
};

/** Strip a `#` trailing comment. AOSP `*_contexts` files use no string literals. */
function stripComment(line: string): string {
	const idx = line.indexOf("#");
	return idx === -1 ? line : line.slice(0, idx);
}

function tokenise(line: string): string[] {
	return line
		.trim()
		.split(/\s+/)
		.filter(t => t.length > 0);
}

function parseSecurityContext(raw: string): SecurityContext | null {
	const first = raw.indexOf(":");
	if (first < 0) return null;
	const second = raw.indexOf(":", first + 1);
	if (second < 0) return null;
	const third = raw.indexOf(":", second + 1);
	if (third < 0) return null;
	const user = raw.slice(0, first);
	const role = raw.slice(first + 1, second);
	const type = raw.slice(second + 1, third);
	const level = raw.slice(third + 1);
	if (user.length === 0 || role.length === 0 || type.length === 0 || level.length === 0) {
		return null;
	}
	return { user, role, type, level };
}

function* enumerateLines(text: string): Iterable<{ tokens: string[]; line: number; raw: string }> {
	const rawLines = text.split("\n");
	for (let i = 0; i < rawLines.length; i++) {
		const stripped = stripComment(rawLines[i] as string);
		const tokens = tokenise(stripped);
		if (tokens.length === 0) continue;
		yield { tokens, line: i + 1, raw: stripped.trim() };
	}
}

/**
 * Parse a `file_contexts` file.
 *
 * Format per line:  `<path-regex>  [-type-flag]?  <context>`
 */
export function parseFileContexts(text: string): FileContextsParseResult {
	const entries: FileContextEntry[] = [];
	const diagnostics: ContextParseDiagnostic[] = [];

	for (const { tokens, line, raw } of enumerateLines(text)) {
		if (tokens.length < 2) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `file_contexts line missing context: '${raw}'`,
			});
			continue;
		}

		let fileType: FileContextFileType | undefined;
		let contextToken: string;
		const pathRegex = tokens[0] as string;

		if (tokens.length === 2) {
			contextToken = tokens[1] as string;
		} else if (tokens.length === 3) {
			const middle = tokens[1] as string;
			if (Object.hasOwn(FILE_TYPE_FLAGS, middle)) {
				fileType = FILE_TYPE_FLAGS[middle];
			} else if (middle !== "--") {
				diagnostics.push({
					severity: "warning",
					line,
					message: `file_contexts unknown file-type flag '${middle}': '${raw}'`,
				});
				continue;
			}
			contextToken = tokens[2] as string;
		} else {
			diagnostics.push({
				severity: "warning",
				line,
				message: `file_contexts line has unexpected extra tokens: '${raw}'`,
			});
			continue;
		}

		const context = parseSecurityContext(contextToken);
		if (context === null) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `file_contexts malformed security context '${contextToken}': '${raw}'`,
			});
			continue;
		}

		entries.push({ pathRegex, fileType, context, line });
	}

	return { entries, diagnostics };
}

/** Parse a `service_contexts` file. Format: `<service-name>  <context>`. */
export function parseServiceContexts(text: string): ServiceContextsParseResult {
	const entries: ServiceContextEntry[] = [];
	const diagnostics: ContextParseDiagnostic[] = [];

	for (const { tokens, line, raw } of enumerateLines(text)) {
		if (tokens.length < 2) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `service_contexts line missing context: '${raw}'`,
			});
			continue;
		}
		if (tokens.length > 2) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `service_contexts line has unexpected extra tokens: '${raw}'`,
			});
			continue;
		}
		const serviceName = tokens[0] as string;
		const context = parseSecurityContext(tokens[1] as string);
		if (context === null) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `service_contexts malformed security context '${tokens[1]}': '${raw}'`,
			});
			continue;
		}
		entries.push({ serviceName, context, line });
	}

	return { entries, diagnostics };
}

/**
 * Parse a `property_contexts` file.
 *
 * Format per line: `<prop-prefix>  <context>  [match-type [args...]]`.
 */
export function parsePropertyContexts(text: string): PropertyContextsParseResult {
	const entries: PropertyContextEntry[] = [];
	const diagnostics: ContextParseDiagnostic[] = [];

	for (const { tokens, line, raw } of enumerateLines(text)) {
		if (tokens.length < 2) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `property_contexts line missing context: '${raw}'`,
			});
			continue;
		}
		const propertyPrefix = tokens[0] as string;
		const context = parseSecurityContext(tokens[1] as string);
		if (context === null) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `property_contexts malformed security context '${tokens[1]}': '${raw}'`,
			});
			continue;
		}
		const matchType = tokens[2];
		const matchArgs = tokens.slice(3);
		entries.push({ propertyPrefix, context, matchType, matchArgs, line });
	}

	return { entries, diagnostics };
}

/**
 * Parse a `genfs_contexts` file.
 *
 * Format per line: `genfscon <fstype> <path-prefix> <context>`.
 */
export function parseGenfsContexts(text: string): GenfsContextsParseResult {
	const entries: GenfsContextEntry[] = [];
	const diagnostics: ContextParseDiagnostic[] = [];

	for (const { tokens, line, raw } of enumerateLines(text)) {
		if (tokens[0] !== "genfscon") {
			diagnostics.push({
				severity: "warning",
				line,
				message: `genfs_contexts line must start with 'genfscon': '${raw}'`,
			});
			continue;
		}
		if (tokens.length < 4) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `genfs_contexts line missing fstype/path/context: '${raw}'`,
			});
			continue;
		}
		if (tokens.length > 4) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `genfs_contexts line has unexpected extra tokens: '${raw}'`,
			});
			continue;
		}
		const context = parseSecurityContext(tokens[3] as string);
		if (context === null) {
			diagnostics.push({
				severity: "warning",
				line,
				message: `genfs_contexts malformed security context '${tokens[3]}': '${raw}'`,
			});
			continue;
		}
		entries.push({
			fsType: tokens[1] as string,
			pathPrefix: tokens[2] as string,
			context,
			line,
		});
	}

	return { entries, diagnostics };
}

/**
 * Resolve `path` against a parsed `file_contexts` table using AOSP's
 * **last-match-wins** semantics: walk the entries in declaration order
 * and return the *last* one whose pathRegex matches `path`. Returns
 * `null` if nothing matched.
 *
 * Patterns are anchored to the full path (we wrap with `^...$`). Patterns
 * containing characters that are invalid in JS RegExp produce no match
 * (we swallow the SyntaxError) — analyzer treats this as "unresolvable"
 * rather than crashing.
 *
 * Limitations vs real AOSP:
 *   - We don't honour the `-type-flag` (we'd need on-disk inode type).
 *   - POSIX-only regex constructs that JS doesn't support fall through.
 */
export function matchPathToContext(path: string, entries: FileContextEntry[]): FileContextEntry | null {
	let last: FileContextEntry | null = null;
	for (const entry of entries) {
		let re: RegExp;
		try {
			re = new RegExp(`^${entry.pathRegex}$`);
		} catch {
			continue;
		}
		if (re.test(path)) {
			last = entry;
		}
	}
	return last;
}
