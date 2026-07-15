/**
 * references-classify — tag a reference Location by its source-level use.
 *
 * Heuristic source-text classifier (no LSP semantic-tokens round-trip):
 *   def         : the reference matches a known definition location.
 *   call        : the line text contains `name(` (boundary-aware).
 *   subscribe   : a symbol-kind-gated C# event/handler `+=` use.
 *   unsubscribe : a symbol-kind-gated C# event/handler `-=` use.
 *   write       : the line text contains `name = ` / `name +=` / `name = …` etc.
 *                 (boundary-aware; type-parameter defaults are rejected).
 *   read        : default.
 */

import { isEnoent } from "@oh-my-pi/pi-utils";
import type { Location, SymbolKind } from "./types";
import { uriToFile } from "./utils";

export type ReferenceKind = "read" | "write" | "def" | "call" | "subscribe" | "unsubscribe";

export interface ClassifiedReference {
	location: Location;
	kind: ReferenceKind;
	/** The line text used for classification (post-trim left-pad). */
	lineText: string;
}

/** Escape a string for inclusion in a JS regex. */
function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build an identifier-boundary regex fragment for `name`. */
function boundary(name: string): string {
	return `(?<![A-Za-z0-9_$])${escapeRegex(name)}(?![A-Za-z0-9_$])`;
}

/**
 * Classify a single line of code by inspecting `lineText`. `name` is the
 * symbol identifier whose reference falls on this line.
 */
export function classifyLine(lineText: string, name: string, symbolKind?: SymbolKind): Exclude<ReferenceKind, "def"> {
	if (!lineText || !name) return "read";
	const id = boundary(name);
	// Event symbols are the left-hand side of C# subscription operators.
	if (symbolKind === 24) {
		const eventRe = new RegExp(`${id}\\s*([+-])=`);
		const eventMatch = eventRe.exec(lineText);
		if (eventMatch?.[1] === "+") return "subscribe";
		if (eventMatch?.[1] === "-") return "unsubscribe";
	}
	// Method/function symbols are the right-hand handler in registrations.
	if (symbolKind === 6 || symbolKind === 12) {
		const handlerRe = new RegExp(`([+-])=\\s*${id}`);
		const handlerMatch = handlerRe.exec(lineText);
		if (handlerMatch?.[1] === "+") return "subscribe";
		if (handlerMatch?.[1] === "-") return "unsubscribe";
	}
	// Call: `name(` — function/method invocation.
	const callRe = new RegExp(`${id}\\s*\\(`);
	if (callRe.test(lineText)) return "call";
	// Write: `name = `, `name += `, `name -= `, `name *= `, `name /= `, `name++`, `name--`.
	// Boundary-aware; declaration locations are overridden to `def` by
	// classifyReferences, and type-parameter defaults are rejected below.
	const writeRe = new RegExp(`${id}\\s*(?:[+\\-*/%|&^]?=(?!=)|\\+\\+|--)`);
	if (writeRe.test(lineText)) {
		// Reject `: name = …` (default type-parameter) — the `:` immediately
		// before the identifier means we're inside a type annotation.
		const beforeRe = new RegExp(`:\\s*${id}\\s*=`);
		if (beforeRe.test(lineText)) return "read";
		return "write";
	}
	return "read";
}

interface DefMatch {
	uri: string;
	line: number; // 0-based
	character: number; // 0-based
}

/**
 * Match a Location against a set of definition locations. Returns true when
 * the reference falls on the same line as any def (URI + start.line).
 *
 * Character offsets are not compared because LSP `references` typically
 * reports the identifier start, while `definition` may report a wider
 * range — same line is the contract that matters.
 */
function isDefinitionMatch(loc: Location, defs: readonly DefMatch[]): boolean {
	for (const d of defs) {
		if (d.uri === loc.uri && d.line === loc.range.start.line) return true;
	}
	return false;
}

/**
 * Classify every reference. `definitions` is the set of known declaration
 * locations for the symbol; references on those (uri,line) pairs are
 * tagged `def`. `name` and optional `symbolKind` drive the line-based
 * call/write/subscription heuristic.
 */
export async function classifyReferences(
	locations: readonly Location[],
	name: string,
	definitions: readonly Location[] = [],
	symbolKind?: SymbolKind,
): Promise<ClassifiedReference[]> {
	const defMatches: DefMatch[] = definitions.map(d => ({
		uri: d.uri,
		line: d.range.start.line,
		character: d.range.start.character,
	}));

	// Read each unique file once.
	const fileCache = new Map<string, string[] | null>();
	const getLine = async (uri: string, line0: number): Promise<string> => {
		const filePath = uriToFile(uri);
		let lines = fileCache.get(filePath);
		if (lines === undefined) {
			try {
				const content = await Bun.file(filePath).text();
				lines = content.split("\n");
			} catch (err) {
				if (isEnoent(err)) {
					lines = null;
				} else {
					throw err;
				}
			}
			fileCache.set(filePath, lines);
		}
		if (!lines) return "";
		return lines[line0] ?? "";
	};

	const out: ClassifiedReference[] = [];
	for (const loc of locations) {
		const lineText = await getLine(loc.uri, loc.range.start.line);
		const kind: ReferenceKind = isDefinitionMatch(loc, defMatches) ? "def" : classifyLine(lineText, name, symbolKind);
		out.push({ location: loc, kind, lineText });
	}
	return out;
}
