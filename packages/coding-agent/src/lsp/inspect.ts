/**
 * Composite `lsp inspect` action.
 *
 * Single call returns: definition, hover, type definition, implementations,
 * and reference count — all fanned out concurrently. If the target is a
 * Kotlin `external fun` or Java `native` method, the JNI bridge is wired in
 * to add the mangled symbol + C++ implementation location.
 *
 * Output shape (schema: 1) is machine-readable JSON. `lsp/render.ts` converts
 * it to formatted TUI output for the human.
 */

import { isEnoent } from "@oh-my-pi/pi-utils";
import { ensureFileOpen, getOrCreateClient, sendRequest, waitForProjectLoaded } from "./client";
import { getServersForFile, loadConfig } from "./config";
import { findGraphHintTarget, formatGraphHint } from "./graph/hints";
import {
	type JniImplementationsContext,
	type JniImplementationsInput,
	runJniImplementations,
} from "./protocol/jni/implementations";
import { javaToJniName } from "./protocol/jni/name-mangling";
import {
	type ExhaustivenessKind,
	exhaustiveAll,
	exhaustivePartial,
	type Provenance,
	provenanceLsp,
	provenanceUnknown,
	SIGNALS_SCHEMA_VERSION,
	type StructuredLspResult,
} from "./signals";
import { parseSymbolInput, resolveSymbolAcrossClients } from "./symbol-resolver";
import type {
	DocumentSymbol,
	Hover,
	Location,
	LocationLink,
	LspClient,
	Position,
	Range,
	TypeHierarchyItem,
} from "./types";
import { extractHoverText, fileToUri, resolveSymbolColumn, uriToFile } from "./utils";

// =============================================================================
// Public types (structured output shape)
// =============================================================================

/** One source location with surrounding context lines. */
export interface LocationWithContext {
	file: string;
	/** [line, character] — 1-based. */
	range: { start: [number, number]; end: [number, number] };
	language: string;
	/** ±3 source lines around the definition. */
	context: string[];
}

/** JNI bridge result — present only when the target is a Java native / Kotlin external fun. */
export interface JniBridgeInfo {
	/** Short-form `Java_…` mangled symbol name. */
	mangled_name: string;
	/** C++ implementation location(s) found via clangd + dynamic scan. */
	cpp_locations: LocationWithContext[];
	/** Raw text from the JNI implementations runner (for debugging). */
	raw: string;
}

/** Same-name declarations found beside the inspected definition. */
export interface InspectOverloads {
	/** Total declarations, including the inspected declaration. */
	count: number;
	/** Hover signatures for at most the first five declarations. */
	signatures: string[];
}

/** Direct (one-hop) type hierarchy around the inspected symbol. */
export interface InspectHierarchy {
	supertypes: string[];
	subtypes: string[];
}

/** Full structured result for `lsp inspect`. */
export interface InspectResult extends StructuredLspResult {
	action: "inspect";
	/** Symbol name as resolved (may differ from the raw input for glob/regex inputs). */
	name: string;
	definition?: LocationWithContext;
	hover?: { signature: string; documentation?: string };
	type?: LocationWithContext;
	implementations: LocationWithContext[];
	/** Same-name sibling declarations in the definition file. */
	overloads?: InspectOverloads;
	/** Direct supertypes and subtypes when the serving LSP supports type hierarchy. */
	hierarchy?: InspectHierarchy;
	/** Total reference count (not a sample — this is the full count). */
	reference_count: number;
	/** Sub-query names that timed out and were excluded from results. */
	timed_out_sub_queries: string[];
	/** JNI bridge info — only present for Java native / Kotlin external fun targets. */
	jni?: JniBridgeInfo;
}

// =============================================================================
// Options
// =============================================================================

export interface InspectOptions {
	cwd: string;
	/** Absolute or cwd-relative file path. Triggers position-based lookup. */
	file?: string;
	/** 1-based line number (used with `file`). */
	line?: number;
	/** 1-based column (optional; derived from `symbol` if absent). */
	col?: number;
	/**
	 * Symbol name for:
	 *  (a) pure name-based lookup when `file` is absent, or
	 *  (b) column resolution within a file+line lookup.
	 */
	symbol?: string;
	signal?: AbortSignal;
}

// =============================================================================
// Constants
// =============================================================================

/** Per sub-query timeout in ms. Partial results are included; timed-out ones are noted. */
const SUB_QUERY_TIMEOUT_MS = 8_000;
/** Maximum implementations to include in the result. */
const MAX_IMPLEMENTATIONS = 10;
/** Maximum overload signatures to fetch; count still reports every sibling. */
const MAX_OVERLOAD_SIGNATURES = 5;
/** Lines of context to read above and below the definition. */
const CONTEXT_LINES = 3;

// =============================================================================
// Public API
// =============================================================================

/**
 * Run a composite inspect over the given target.
 *
 * Never throws — errors populate the `timed_out_sub_queries` field or set
 * `definition` / related fields to undefined.
 */
export async function runInspect(options: InspectOptions): Promise<InspectResult> {
	const { cwd, signal } = options;

	// ── 1. Resolve to { client, uri, position, name } ──────────────────────
	const resolution = await resolveTarget(options);
	if (!resolution) {
		return emptyResult(options.symbol ?? options.file ?? "(unknown)", "symbol not found or no active LSP");
	}

	const { client, uri, position, name } = resolution;

	// ── 2. Wait for project indexing on cross-file actions ──────────────────
	try {
		await withTimeout(waitForProjectLoaded(client, signal), SUB_QUERY_TIMEOUT_MS, signal);
	} catch {
		// Not fatal — continue with whatever is indexed.
	}

	// ── 3. Fan out concurrently ─────────────────────────────────────────────
	const [defResult, hoverResult, typeResult, implResult, refsResult] = await Promise.allSettled([
		withTimeout(
			sendRequest(client, "textDocument/definition", { textDocument: { uri }, position }, signal),
			SUB_QUERY_TIMEOUT_MS,
			signal,
		),
		withTimeout(
			sendRequest(client, "textDocument/hover", { textDocument: { uri }, position }, signal),
			SUB_QUERY_TIMEOUT_MS,
			signal,
		),
		withTimeout(
			sendRequest(client, "textDocument/typeDefinition", { textDocument: { uri }, position }, signal),
			SUB_QUERY_TIMEOUT_MS,
			signal,
		),
		withTimeout(
			sendRequest(client, "textDocument/implementation", { textDocument: { uri }, position }, signal),
			SUB_QUERY_TIMEOUT_MS,
			signal,
		),
		withTimeout(
			sendRequest(
				client,
				"textDocument/references",
				{ textDocument: { uri }, position, context: { includeDeclaration: false } },
				signal,
			),
			SUB_QUERY_TIMEOUT_MS,
			signal,
		),
	]);

	// ── 4. Process results ──────────────────────────────────────────────────
	const timedOut: string[] = [];

	const defLocations =
		defResult.status === "fulfilled"
			? normalizeLocations(defResult.value as Location | Location[] | LocationLink | LocationLink[] | null)
			: (() => {
					timedOut.push("definition");
					return [];
				})();

	const hoverRaw =
		hoverResult.status === "fulfilled"
			? (hoverResult.value as Hover | null)
			: (() => {
					timedOut.push("hover");
					return null;
				})();

	const typeLocations =
		typeResult.status === "fulfilled"
			? normalizeLocations(typeResult.value as Location | Location[] | LocationLink | LocationLink[] | null)
			: (() => {
					timedOut.push("type_definition");
					return [];
				})();

	const implLocations =
		implResult.status === "fulfilled"
			? normalizeLocations(implResult.value as Location | Location[] | LocationLink | LocationLink[] | null)
			: (() => {
					timedOut.push("implementation");
					return [];
				})();

	const refs =
		refsResult.status === "fulfilled"
			? ((refsResult.value as Location[] | null) ?? [])
			: (() => {
					timedOut.push("references");
					return [];
				})();

	// ── 5. Build LocationWithContext entries ────────────────────────────────
	const defLoc = defLocations[0] ? await locationWithContext(defLocations[0], cwd) : undefined;
	const typeLoc = typeLocations[0] ? await locationWithContext(typeLocations[0], cwd) : undefined;
	const implLocs = await Promise.all(
		implLocations.slice(0, MAX_IMPLEMENTATIONS).map(l => locationWithContext(l, cwd)),
	);

	// ── 6. Hover ────────────────────────────────────────────────────────────
	const hoverText = hoverRaw ? extractHoverText(hoverRaw.contents) : undefined;
	const hoverParsed = hoverText ? parseHover(hoverText) : undefined;

	// ── 7. Best-effort enrichments ──────────────────────────────────────────
	const definition = defLocations[0];
	const [overloads, hierarchy] = await Promise.all([
		definition
			? bestEffort(withTimeout(inspectOverloads(client, definition, name, signal), SUB_QUERY_TIMEOUT_MS, signal))
			: undefined,
		supportsTypeHierarchy(client)
			? bestEffort(withTimeout(inspectHierarchy(client, uri, position, signal), SUB_QUERY_TIMEOUT_MS, signal))
			: undefined,
	]);

	// ── 8. JNI bridge ───────────────────────────────────────────────────────
	let jni: JniBridgeInfo | undefined;
	if (hoverText && isNativeMethod(hoverText)) {
		// Try to determine class FQN + method name from the resolution context
		const jniTarget = buildJniTarget(name, resolution.containerName);
		if (jniTarget) {
			jni = await tryJniBridge(jniTarget, { cwd, signal });
		}
	}

	// ── 9. Signals ──────────────────────────────────────────────────────────
	const partial = timedOut.length > 0;
	const provenance: Provenance = provenanceLsp(partial);

	let exhaustiveness: ExhaustivenessKind;
	if (partial) {
		exhaustiveness = exhaustivePartial(`sub-queries timed out: ${timedOut.join(", ")}`);
	} else {
		exhaustiveness = exhaustiveAll();
	}

	// Rationale/doc edges are the graph's unique value (invisible to LSP) —
	// they displace the default call_hierarchy pivot when present.
	const graphTarget = await findGraphHintTarget(cwd, name);
	const nextStep = graphTarget?.hasRationaleEdges
		? formatGraphHint(name, "rationale")
		: implLocs.length > 0 || refs.length > 5
			? `lsp call_hierarchy(symbol: '${name}', direction: 'in')`
			: undefined;

	// ── 10. Assemble result ─────────────────────────────────────────────────
	return {
		schema: SIGNALS_SCHEMA_VERSION,
		action: "inspect",
		name,
		definition: defLoc,
		hover: hoverParsed,
		type: typeLoc,
		implementations: implLocs,
		overloads,
		hierarchy,
		reference_count: refs.length,
		timed_out_sub_queries: timedOut,
		jni,
		provenance,
		exhaustiveness,
		next_step: nextStep,
	};
}

// =============================================================================
// Resolution helpers
// =============================================================================

interface TargetResolution {
	client: LspClient;
	uri: string;
	position: { line: number; character: number };
	name: string;
	kind?: number;
	containerName?: string;
}

async function resolveTarget(options: InspectOptions): Promise<TargetResolution | null> {
	const { cwd, file, line, col, symbol, signal } = options;

	if (file) {
		return resolvePositionTarget(cwd, file, line ?? 1, col, symbol, signal);
	}

	if (symbol) {
		return resolveNameTarget(cwd, symbol, signal);
	}

	return null;
}

async function resolvePositionTarget(
	cwd: string,
	filePath: string,
	line: number, // 1-based
	col: number | undefined,
	symbol: string | undefined,
	signal?: AbortSignal,
): Promise<TargetResolution | null> {
	const absPath = filePath.startsWith("/") ? filePath : `${cwd}/${filePath}`;
	const config = loadConfig(cwd);
	const servers = getServersForFile(config, absPath);
	if (servers.length === 0) return null;

	const [, serverConfig] = servers[0]!;
	const client = await getOrCreateClient(serverConfig, cwd);
	await ensureFileOpen(client, absPath, signal);

	const resolvedCol = col !== undefined ? col - 1 : await resolveSymbolColumn(absPath, line, symbol);

	const uri = fileToUri(absPath);
	const position = { line: line - 1, character: resolvedCol };

	return {
		client,
		uri,
		position,
		name: symbol ?? `${filePath}:${line}`,
	};
}

async function resolveNameTarget(
	_cwd: string,
	rawSymbol: string,
	signal?: AbortSignal,
): Promise<TargetResolution | null> {
	const parsed = parseSymbolInput(rawSymbol);
	const resolved = await resolveSymbolAcrossClients(parsed, signal);
	if (resolved.length === 0) return null;

	const { client, symbol } = resolved[0]!;
	const uri = symbol.location.uri;
	const position = symbol.location.range.start;
	const absPath = uriToFile(uri);

	await ensureFileOpen(client, absPath, signal).catch(() => {});

	return {
		client,
		uri,
		position,
		name: symbol.name,
		kind: symbol.kind,
		containerName: symbol.containerName,
	};
}

// =============================================================================
// Best-effort enrichments
// =============================================================================

async function inspectOverloads(
	client: LspClient,
	definition: Location,
	name: string,
	signal?: AbortSignal,
): Promise<InspectOverloads | undefined> {
	await ensureFileOpen(client, uriToFile(definition.uri), signal);
	const symbols = (await sendRequest(
		client,
		"textDocument/documentSymbol",
		{ textDocument: { uri: definition.uri } },
		signal,
	)) as DocumentSymbol[] | null;
	if (!symbols) return undefined;

	const siblings = findSameNameSiblings(symbols, name, definition.range.start);
	if (!siblings || siblings.length < 2) return undefined;

	const hoverResults = await Promise.allSettled(
		siblings
			.slice(0, MAX_OVERLOAD_SIGNATURES)
			.map(symbol =>
				sendRequest(
					client,
					"textDocument/hover",
					{ textDocument: { uri: definition.uri }, position: symbol.selectionRange.start },
					signal,
				),
			),
	);
	const signatures: string[] = [];
	for (const result of hoverResults) {
		if (result.status !== "fulfilled" || !result.value) continue;
		const hover = result.value as Hover;
		const text = extractHoverText(hover.contents);
		if (text) signatures.push(parseHover(text).signature);
	}
	return { count: siblings.length, signatures };
}

function findSameNameSiblings(
	symbols: DocumentSymbol[],
	name: string,
	definitionPosition: Position,
): DocumentSymbol[] | undefined {
	const definition = symbols.find(
		symbol => symbol.name === name && positionInRange(definitionPosition, symbol.selectionRange),
	);
	if (definition) return symbols.filter(symbol => symbol.name === name);

	for (const symbol of symbols) {
		if (!symbol.children) continue;
		const nested = findSameNameSiblings(symbol.children, name, definitionPosition);
		if (nested) return nested;
	}
	return undefined;
}

function positionInRange(position: Position, range: Range): boolean {
	return comparePosition(position, range.start) >= 0 && comparePosition(position, range.end) <= 0;
}

function comparePosition(left: Position, right: Position): number {
	return left.line === right.line ? left.character - right.character : left.line - right.line;
}

function supportsTypeHierarchy(client: LspClient): boolean {
	const provider = client.serverCapabilities?.typeHierarchyProvider;
	return provider !== undefined && provider !== false;
}

async function inspectHierarchy(
	client: LspClient,
	uri: string,
	position: Position,
	signal?: AbortSignal,
): Promise<InspectHierarchy | undefined> {
	const prepared = (await sendRequest(
		client,
		"textDocument/prepareTypeHierarchy",
		{ textDocument: { uri }, position },
		signal,
	)) as TypeHierarchyItem[] | null;
	const item = prepared?.[0];
	if (!item) return undefined;

	const [superResult, subResult] = await Promise.allSettled([
		sendRequest(client, "typeHierarchy/supertypes", { item }, signal),
		sendRequest(client, "typeHierarchy/subtypes", { item }, signal),
	]);
	const supertypes =
		superResult.status === "fulfilled" ? hierarchyNames((superResult.value as TypeHierarchyItem[] | null) ?? []) : [];
	const subtypes =
		subResult.status === "fulfilled" ? hierarchyNames((subResult.value as TypeHierarchyItem[] | null) ?? []) : [];
	if (supertypes.length === 0 && subtypes.length === 0) return undefined;
	return { supertypes, subtypes };
}

function hierarchyNames(items: TypeHierarchyItem[]): string[] {
	return items.map(item => (item.detail ? `${item.name} (${item.detail})` : item.name));
}

async function bestEffort<T>(promise: Promise<T>): Promise<T | undefined> {
	try {
		return await promise;
	} catch {
		return undefined;
	}
}

// =============================================================================
// JNI bridge helpers
// =============================================================================

/** Heuristic: hover text mentions `native` keyword or `external fun` (Kotlin). */
function isNativeMethod(hoverText: string): boolean {
	return /\bnative\b/.test(hoverText) || /\bexternal\s+fun\b/.test(hoverText);
}

/**
 * Build a JNI target string (`pkg.Class.method`) from the resolved name and container.
 *
 * Returns null when we cannot determine a valid FQN.
 */
function buildJniTarget(name: string, containerName?: string): string | null {
	if (!containerName) return null;
	// containerName is often already the qualified class: `com.example.MyClass`
	// name is the method: `nativeDoThing`
	return `${containerName}.${name}`;
}

async function tryJniBridge(target: string, ctx: JniImplementationsContext): Promise<JniBridgeInfo | undefined> {
	try {
		// Derive mangled name from the target
		const lastDot = target.lastIndexOf(".");
		if (lastDot < 0) return undefined;
		const classFqn = target.slice(0, lastDot);
		const methodName = target.slice(lastDot + 1);
		const mangled = javaToJniName(classFqn, methodName);

		const input: JniImplementationsInput = { target };
		const raw = await runJniImplementations(input, ctx);

		// Parse C++ locations from the raw text (format: "  file:line:col  static  symbol")
		const cppLocs = parseCppLocations(raw, ctx.cwd);

		return { mangled_name: mangled, cpp_locations: cppLocs, raw };
	} catch {
		return undefined;
	}
}

/** Extract LocationWithContext entries from the plain-text JNI implementations output. */
function parseCppLocations(raw: string, _cwd: string): LocationWithContext[] {
	const results: LocationWithContext[] = [];
	// Line format: "  path/to/file.cpp:42:1  static|dynamic  symbol"
	const lineRe = /^\s+(.+?):(\d+):(\d+)\s+(?:static|dynamic)/;
	for (const line of raw.split("\n")) {
		const m = lineRe.exec(line);
		if (!m) continue;
		const file = m[1]!;
		const ln = parseInt(m[2]!, 10);
		const ch = parseInt(m[3]!, 10);
		results.push({
			file,
			range: { start: [ln, ch], end: [ln, ch] },
			language: "cpp",
			context: [],
		});
	}
	return results;
}

// =============================================================================
// Location helpers
// =============================================================================

function normalizeLocations(result: Location | Location[] | LocationLink | LocationLink[] | null): Location[] {
	if (!result) return [];
	const raw = Array.isArray(result) ? result : [result];
	return raw.flatMap(loc => {
		if ("uri" in loc) return [loc as Location];
		if ("targetUri" in loc) {
			const link = loc as LocationLink;
			return [{ uri: link.targetUri, range: link.targetSelectionRange ?? link.targetRange }];
		}
		return [];
	});
}

async function locationWithContext(location: Location, cwd: string): Promise<LocationWithContext> {
	const absPath = uriToFile(location.uri);
	const relPath = absPath.startsWith(`${cwd}/`) ? absPath.slice(cwd.length + 1) : absPath;
	const start = location.range.start;
	const end = location.range.end;

	// Detect language from extension
	const ext = absPath.split(".").pop() ?? "";
	const language = extToLang(ext);

	// Read context lines
	let context: string[] = [];
	try {
		const text = await Bun.file(absPath).text();
		const lines = text.split("\n");
		const idx = start.line; // 0-based
		const from = Math.max(0, idx - CONTEXT_LINES);
		const to = Math.min(lines.length - 1, idx + CONTEXT_LINES);
		context = lines.slice(from, to + 1);
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}

	return {
		file: relPath,
		range: {
			start: [start.line + 1, start.character + 1],
			end: [end.line + 1, end.character + 1],
		},
		language,
		context,
	};
}

// =============================================================================
// Hover parsing
// =============================================================================

function parseHover(text: string): { signature: string; documentation?: string } {
	// Strip markdown code fences to extract the signature
	const codeBlockMatch = text.match(/```(?:\w*\n)?([\s\S]*?)```/);
	const signature = codeBlockMatch ? codeBlockMatch[1].trim() : (text.split("\n")[0] ?? text);

	// Documentation is the text outside of the first code block
	let documentation: string | undefined;
	if (codeBlockMatch) {
		const afterCode = text.slice((codeBlockMatch.index ?? 0) + codeBlockMatch[0].length).trim();
		if (afterCode) documentation = afterCode;
	}

	return { signature: signature.slice(0, 500), documentation: documentation?.slice(0, 1000) };
}

// =============================================================================
// Utilities
// =============================================================================

/** Race a promise against a timeout. Rejects with a named timeout error on expiry. */
async function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
	const timeoutSignal = AbortSignal.timeout(ms);
	const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

	return new Promise<T>((resolve, reject) => {
		effectiveSignal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
		promise.then(resolve, reject);
	});
}

function extToLang(ext: string): string {
	const map: Record<string, string> = {
		ts: "typescript",
		tsx: "typescript",
		js: "javascript",
		jsx: "javascript",
		java: "java",
		kt: "kotlin",
		kts: "kotlin",
		cpp: "cpp",
		cc: "cpp",
		cxx: "cpp",
		c: "c",
		h: "cpp",
		hpp: "cpp",
		py: "python",
		go: "go",
		rs: "rust",
		cs: "csharp",
		rb: "ruby",
		dart: "dart",
		lua: "lua",
		swift: "swift",
	};
	return map[ext.toLowerCase()] ?? ext;
}

function emptyResult(name: string, error: string): InspectResult {
	return {
		schema: SIGNALS_SCHEMA_VERSION,
		action: "inspect",
		name,
		implementations: [],
		reference_count: 0,
		timed_out_sub_queries: [],
		provenance: provenanceUnknown(),
		exhaustiveness: exhaustivePartial(error),
		fall_through: `search(pattern: '${name.replace(/'/g, "\\'")}', paths: ['./'])`,
	};
}
