/**
 * Symbol-name resolver for `lsp inspect`, `lsp call_hierarchy`, and `lsp type_hierarchy`.
 *
 * Accepts four input shapes and resolves each to one or more LSP
 * SymbolInformation entries for subsequent position-based requests:
 *
 *   1. Qualified name  — `Class.method`, `ns::fn`, `pkg.Class.method`
 *   2. Glob pattern    — `*Resolver`, `Foo*`, `*Bar*`  (contains * or ?)
 *   3. Regex           — `/pattern/flags`
 *   4. Workspace-wide  — bare name, e.g. `handleRequest`
 *
 * Position-based lookup (`file:line[:col]`) is handled directly in
 * `inspect.ts` using the `file`/`line`/`symbol` params — not here.
 */

import { logger } from "@oh-my-pi/pi-utils";
import { getAllLspClients, sendRequest } from "./client";
import type { LspClient, SymbolInformation } from "./types";

// =============================================================================
// Public types
// =============================================================================

export type SymbolInputKind = "qualified" | "glob" | "regex" | "bare";

export interface ParsedSymbolInput {
	kind: SymbolInputKind;
	/** Normalised query to send to workspace/symbol (glob/regex converted to search string). */
	query: string;
	/** Original raw input, preserved for error messages and next_step hints. */
	raw: string;
	/** Compiled regex for client-side filtering when kind === "regex". */
	regex?: RegExp;
}

export interface ResolvedSymbol {
	client: LspClient;
	symbol: SymbolInformation;
}

// =============================================================================
// Parsing
// =============================================================================

/**
 * Parse a raw symbol input string into a typed descriptor.
 *
 * Detection order (first match wins):
 *   1. Starts and ends with `/` optionally followed by flags → regex
 *   2. Contains `*` or `?` → glob
 *   3. Contains `::` or a `.` between word chars → qualified name (split for the
 *      last segment, which is what workspace/symbol is most likely to match)
 *   4. Everything else → bare name
 */
export function parseSymbolInput(raw: string): ParsedSymbolInput {
	const trimmed = raw.trim();

	// Regex: /pattern/flags
	const regexMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
	if (regexMatch) {
		const pattern = regexMatch[1];
		const flags = regexMatch[2];
		let regex: RegExp | undefined;
		try {
			regex = new RegExp(pattern, flags);
		} catch {
			// Malformed regex — fall through to glob/bare with the raw string.
		}
		if (regex) {
			// Query workspace/symbol with an empty string (returns all) then
			// filter client-side.  Some servers support partial queries so we
			// also try extracting a literal prefix from the pattern.
			const literalPrefix = pattern.match(/^([A-Za-z0-9_]+)/)?.[1] ?? "";
			return { kind: "regex", query: literalPrefix, raw: trimmed, regex };
		}
	}

	// Glob: contains * or ?
	if (trimmed.includes("*") || trimmed.includes("?")) {
		return { kind: "glob", query: trimmed, raw: trimmed };
	}

	// Qualified: contains :: or <word>.<word> (but not file extensions like .ts)
	if (trimmed.includes("::") || /\w\.\w/.test(trimmed)) {
		// For workspace/symbol, use the last segment as the query (most specific).
		const segments = trimmed.split(/::|\./);
		const last = segments[segments.length - 1] ?? trimmed;
		return { kind: "qualified", query: last, raw: trimmed };
	}

	// Bare name
	return { kind: "bare", query: trimmed, raw: trimmed };
}

// =============================================================================
// Resolution
// =============================================================================

const WORKSPACE_SYMBOL_LIMIT = 200;
const PER_CLIENT_TIMEOUT_MS = 5_000;

/**
 * Resolve a parsed symbol input across all active LSP clients.
 *
 * Returns the matching symbols in score order (exact name matches first,
 * then partial matches). For regex inputs, client-side filtering is applied
 * after the workspace/symbol response.
 *
 * Never throws — individual client failures are logged and skipped.
 */
export async function resolveSymbolAcrossClients(
	parsed: ParsedSymbolInput,
	signal?: AbortSignal,
): Promise<ResolvedSymbol[]> {
	const clients = getAllLspClients();
	if (clients.length === 0) return [];

	const results = await Promise.allSettled(clients.map(client => queryClientSymbols(client, parsed, signal)));

	const out: ResolvedSymbol[] = [];
	const seen = new Set<string>();

	for (const r of results) {
		if (r.status !== "fulfilled") continue;
		for (const { client, symbol } of r.value) {
			// Deduplicate by URI + name (multiple clients may index the same file)
			const key = `${symbol.location.uri}#${symbol.name}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ client, symbol });
		}
	}

	// Exact-name matches first, then partial
	return sortByMatchQuality(out, parsed);
}

/**
 * Convenience: parse + resolve in one call.
 * Returns an empty array when the symbol cannot be found or no LSP is active.
 */
export async function resolveSymbol(raw: string, signal?: AbortSignal): Promise<ResolvedSymbol[]> {
	return resolveSymbolAcrossClients(parseSymbolInput(raw), signal);
}

// =============================================================================
// Internal helpers
// =============================================================================

async function queryClientSymbols(
	client: LspClient,
	parsed: ParsedSymbolInput,
	signal?: AbortSignal,
): Promise<ResolvedSymbol[]> {
	const timeoutSignal = AbortSignal.timeout(PER_CLIENT_TIMEOUT_MS);
	const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

	let raw: SymbolInformation[] | null;
	try {
		raw = (await sendRequest(client, "workspace/symbol", { query: parsed.query }, effectiveSignal)) as
			| SymbolInformation[]
			| null;
	} catch (err) {
		logger.debug("symbol-resolver: workspace/symbol failed", {
			query: parsed.query,
			error: err instanceof Error ? err.message : String(err),
		});
		return [];
	}

	if (!raw || raw.length === 0) return [];

	let filtered: SymbolInformation[];

	switch (parsed.kind) {
		case "regex": {
			const re = parsed.regex!;
			filtered = raw.filter(s => re.test(s.name));
			break;
		}
		case "glob": {
			const re = globToRegex(parsed.query);
			filtered = raw.filter(s => re.test(s.name));
			break;
		}
		case "qualified": {
			// For qualified names, prefer symbols whose fully-qualified container
			// matches the prefix.  Fall back to last-segment exact match.
			const lastSegment = parsed.raw.split(/::|\./)[parsed.raw.split(/::|\./s).length - 1] ?? parsed.raw;
			filtered = raw.filter(s => {
				if (s.name === lastSegment) return true;
				const container = s.containerName;
				if (!container) return false;
				// Check if the qualified path ends with the input
				const fqn = `${container}.${s.name}`;
				return fqn === parsed.raw || fqn.endsWith(`.${parsed.raw}`) || fqn.endsWith(`::${parsed.raw}`);
			});
			// If nothing matched via qualification, fall back to last-segment match
			if (filtered.length === 0) {
				filtered = raw.filter(s => s.name === lastSegment);
			}
			break;
		}
		default: {
			// bare — exact or prefix match
			filtered = raw.filter(s => s.name === parsed.query || s.name.startsWith(parsed.query));
			break;
		}
	}

	return filtered.slice(0, WORKSPACE_SYMBOL_LIMIT).map(symbol => ({ client, symbol }));
}

/** Convert a glob pattern to a RegExp (supports * and ? only). */
function globToRegex(glob: string): RegExp {
	const escaped = glob
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "i");
}

/** Sort resolved symbols: exact name first, then qualified-match, then partial. */
function sortByMatchQuality(results: ResolvedSymbol[], parsed: ParsedSymbolInput): ResolvedSymbol[] {
	const raw = parsed.raw;
	const lastSegment = raw.split(/::|\./)[raw.split(/::|\./s).length - 1] ?? raw;

	return [...results].sort((a, b) => {
		const scoreA = matchScore(a.symbol, lastSegment, raw);
		const scoreB = matchScore(b.symbol, lastSegment, raw);
		return scoreB - scoreA;
	});
}

function matchScore(sym: SymbolInformation, lastSegment: string, fullInput: string): number {
	if (sym.name === fullInput) return 3;
	if (sym.name === lastSegment) return 2;
	const container = sym.containerName;
	if (container) {
		const fqn = `${container}.${sym.name}`;
		if (fqn === fullInput || fqn.endsWith(`.${fullInput}`)) return 2;
	}
	if (sym.name.startsWith(lastSegment)) return 1;
	return 0;
}
