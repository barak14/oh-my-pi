/**
 * findHowUsed — composite "how is this symbol used?" answer in one call.
 *
 * Returns the definition signature, a blast-radius summary (hit count +
 * unique file count), and 2–3 representative call sites with ±2 lines of
 * context each.  Replaces a four-step search → definition → references →
 * Read loop.
 */

import * as crypto from "node:crypto";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { getClientByLanguage, sendRequest } from "./client";
import type { Location, LspClient, SymbolInformation } from "./types";
import { uriToFile } from "./utils";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface HowUsedSite {
	/** Absolute path of the call site. */
	file: string;
	/** 1-based line. */
	line: number;
	/** 1-based character offset. */
	character: number;
	/** The matched line text (verbatim). */
	hit: string;
	/** ±2 surrounding lines, ordered ascending; excludes the hit line. */
	context: string[];
}

export interface HowUsedResult {
	symbolName: string;
	/** Definition location (1-based) or null when unresolved. */
	definition: { file: string; line: number; character: number; signature: string } | null;
	/** Hit count across all references (post-LSP). */
	totalHits: number;
	/** Unique file count among all references. */
	uniqueFiles: number;
	/** Representative sites (≤ `sampleSize`). */
	sites: HowUsedSite[];
	/** Number of refs hidden by sampling/dedup. */
	hidden: number;
	/** Human-readable error / partial reason, or null. */
	error: string | null;
}

export interface FindHowUsedOptions {
	/** Maximum representative sites to return. Default 3, capped at 10. */
	sampleSize?: number;
	/**
	 * LSP language ids to query for `workspace/symbol`. Defaults to
	 * `["typescript", "javascript"]`. Provided so non-JS languages can opt
	 * in once their LSP serves call hierarchy / references.
	 */
	languages?: readonly string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_SAMPLE = 3;
const MAX_SAMPLE = 10;
const DEFAULT_LANGUAGES: readonly string[] = ["typescript", "javascript"];
const SIGNATURE_PREVIEW_MAX = 100;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Collect deduped clients across the configured language ids. */
function collectClients(languages: readonly string[]): LspClient[] {
	const seen = new Set<LspClient>();
	const out: LspClient[] = [];
	for (const lang of languages) {
		for (const client of getClientByLanguage(lang)) {
			if (seen.has(client)) continue;
			seen.add(client);
			out.push(client);
		}
	}
	return out;
}

/** Workspace/symbol with exact-name filter (workspace symbol is fuzzy). */
async function resolveSymbol(
	clients: readonly LspClient[],
	name: string,
): Promise<{ client: LspClient; symbol: SymbolInformation } | null> {
	for (const client of clients) {
		try {
			const result = (await sendRequest(client, "workspace/symbol", { query: name })) as SymbolInformation[] | null;
			if (!result) continue;
			for (const sym of result) {
				if (sym.name === name) return { client, symbol: sym };
			}
		} catch (err) {
			logger.debug("findHowUsed: workspace/symbol failed", {
				name,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return null;
}

/** A single line preview, trimmed and width-capped. */
function signaturePreview(rawLine: string, max = SIGNATURE_PREVIEW_MAX): string {
	const compact = rawLine.replace(/\s+/g, " ").trim();
	if (compact.length <= max) return compact;
	return `${compact.slice(0, max - 1)}…`;
}

/** Normalise a context window for hashing (collapse whitespace, drop blanks). */
function normalizeContextForHash(lines: readonly string[]): string {
	return lines
		.map(l => l.replace(/\s+/g, " ").trim())
		.filter(Boolean)
		.join("\n");
}

function hashContext(lines: readonly string[]): string {
	return crypto.createHash("sha1").update(normalizeContextForHash(lines)).digest("hex");
}

/** Read ±2 lines around a 1-based line number from a file's lines array. */
function extractWindow(
	fileLines: readonly string[],
	line1: number,
): { before: string[]; hit: string; after: string[] } {
	const idx0 = line1 - 1;
	const before = fileLines.slice(Math.max(0, idx0 - 2), idx0);
	const hit = fileLines[idx0] ?? "";
	const after = fileLines.slice(idx0 + 1, idx0 + 3);
	return { before, hit, after };
}

async function readLinesCached(filePath: string, cache: Map<string, string[] | null>): Promise<string[] | null> {
	const cached = cache.get(filePath);
	if (cached !== undefined) return cached;
	try {
		const content = await Bun.file(filePath).text();
		const lines = content.split("\n");
		cache.set(filePath, lines);
		return lines;
	} catch (err) {
		if (isEnoent(err)) {
			cache.set(filePath, null);
			return null;
		}
		throw err;
	}
}

/**
 * One pass for first-per-file selection, then a second relaxed pass for
 * remaining slots. Drops duplicate-context hits via SHA-1 of the window.
 */
async function pickRepresentativeSites(
	refs: readonly Location[],
	maxSites: number,
): Promise<{ sites: HowUsedSite[]; hidden: number }> {
	const sorted = [...refs].sort((a, b) => {
		const fileCmp = a.uri.localeCompare(b.uri);
		return fileCmp !== 0 ? fileCmp : a.range.start.line - b.range.start.line;
	});

	const selected: HowUsedSite[] = [];
	const seenHashes = new Set<string>();
	const fileReadCache = new Map<string, string[] | null>();
	const seenFiles = new Set<string>();
	const remainder: Location[] = [];

	const consider = async (ref: Location, allowFileRevisit: boolean): Promise<"selected" | "deferred" | "drop"> => {
		if (selected.length >= maxSites) return "drop";
		if (!allowFileRevisit && seenFiles.has(ref.uri)) return "deferred";
		const filePath = uriToFile(ref.uri);
		const lines = await readLinesCached(filePath, fileReadCache);
		const line1 = ref.range.start.line + 1;
		const window = lines ? extractWindow(lines, line1) : { before: [], hit: "", after: [] };
		const contextLines = [...window.before, window.hit, ...window.after];
		if (lines) {
			const hash = hashContext(contextLines);
			if (seenHashes.has(hash)) return "drop";
			seenHashes.add(hash);
		}
		seenFiles.add(ref.uri);
		selected.push({
			file: filePath,
			line: line1,
			character: ref.range.start.character + 1,
			hit: window.hit,
			context: [...window.before, ...window.after],
		});
		return "selected";
	};

	for (const ref of sorted) {
		const r = await consider(ref, false);
		if (r === "deferred") remainder.push(ref);
		if (selected.length >= maxSites) break;
	}
	for (const ref of remainder) {
		if (selected.length >= maxSites) break;
		await consider(ref, true);
	}

	const hidden = refs.length - selected.length;
	return { sites: selected, hidden };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve `name` and return its definition, blast-radius counts, and a
 * sample of representative call sites.
 *
 * @param cwd  Working directory (reserved for future per-workspace LSP
 *             routing; currently iterates all matching language clients).
 * @param name Symbol name to resolve via `workspace/symbol` (exact match).
 * @param opts See {@link FindHowUsedOptions}.
 */
export async function findHowUsed(cwd: string, name: string, opts: FindHowUsedOptions = {}): Promise<HowUsedResult> {
	void cwd;
	const sampleSize = Math.min(MAX_SAMPLE, Math.max(1, opts.sampleSize ?? DEFAULT_SAMPLE));
	const languages = opts.languages ?? DEFAULT_LANGUAGES;

	const clients = collectClients(languages);
	if (clients.length === 0) {
		return emptyResult(name, "no active typescript/javascript LSP clients");
	}

	const resolved = await resolveSymbol(clients, name);
	if (!resolved) {
		return emptyResult(name, "symbol not found");
	}

	const { client, symbol } = resolved;
	const defUri = symbol.location.uri;
	const defStart = symbol.location.range.start;

	// Definition line (with signature preview).
	let signature = "";
	const defFilePath = uriToFile(defUri);
	try {
		const content = await Bun.file(defFilePath).text();
		const fileLines = content.split("\n");
		signature = signaturePreview(fileLines[defStart.line] ?? "");
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}

	const definition: HowUsedResult["definition"] = {
		file: defFilePath,
		line: defStart.line + 1,
		character: defStart.character + 1,
		signature,
	};

	// References at the definition position.
	let refsResult: Location[] | null = null;
	try {
		refsResult = (await sendRequest(client, "textDocument/references", {
			textDocument: { uri: defUri },
			position: defStart,
			context: { includeDeclaration: false },
		})) as Location[] | null;
	} catch (err) {
		return {
			symbolName: name,
			definition,
			totalHits: 0,
			uniqueFiles: 0,
			sites: [],
			hidden: 0,
			error: `references lookup failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	const refs = refsResult ?? [];
	const totalHits = refs.length;
	const uniqueFiles = new Set(refs.map(r => r.uri)).size;

	if (totalHits === 0) {
		return {
			symbolName: name,
			definition,
			totalHits: 0,
			uniqueFiles: 0,
			sites: [],
			hidden: 0,
			error: null,
		};
	}

	const { sites, hidden } = await pickRepresentativeSites(refs, sampleSize);

	return {
		symbolName: name,
		definition,
		totalHits,
		uniqueFiles,
		sites,
		hidden,
		error: null,
	};
}

function emptyResult(name: string, error: string): HowUsedResult {
	return {
		symbolName: name,
		definition: null,
		totalHits: 0,
		uniqueFiles: 0,
		sites: [],
		hidden: 0,
		error,
	};
}
