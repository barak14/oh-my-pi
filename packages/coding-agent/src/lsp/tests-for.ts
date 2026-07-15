/**
 * findTestsFor — return the test blocks that exercise a given symbol.
 *
 * Strategy:
 *   1. workspace/symbol — find the symbol declaration across active
 *      typescript/javascript LSP clients; keep exact-name hits only
 *      (workspace symbol is fuzzy).
 *   2. textDocument/prepareCallHierarchy — at the declaration position.
 *   3. callHierarchy/incomingCalls — collect direct callers.
 *   4. Filter callers to `*.test.*` / `*.spec.*` files.
 *   5. Backward-scan up to {@link SCAN_BUDGET} lines for the nearest
 *      describe/it/test block.
 *
 * Limitation: one-hop only. Indirect callers (helper → test) are
 * **not** surfaced. If a test calls a wrapper that wraps the target,
 * the wrapper shows up as a non-test caller and gets filtered out.
 *
 * Limitation: describe/it scan is JS/TS-only by design — only
 * typescript and javascript LSP clients are queried.
 */

import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { getClientByLanguage, sendRequest } from "./client";
import type {
	CallHierarchyIncomingCall,
	CallHierarchyIncomingCallsResponse,
	CallHierarchyItem,
	CallHierarchyPrepareResponse,
	LspClient,
	Position,
	SymbolInformation,
} from "./types";
import { uriToFile } from "./utils";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** A JavaScript test block or C# attributed method enclosing a test caller. */
export interface TestEnclosingBlock {
	kind: "describe" | "it" | "test";
	/** JavaScript test title or C# `Fixture.Method` label. */
	name: string;
	/** 1-based line of the JavaScript block header or C# method declaration. */
	line: number;
}

/** A single test-file caller of the queried symbol. */
export interface TestForHit {
	/** Absolute file path of the test caller. */
	file: string;
	/** 1-based line where the caller invokes the symbol. */
	callerLine: number;
	/** Nearest enclosing JavaScript test block or C# attributed method. */
	enclosingBlock: TestEnclosingBlock | null;
}

/** Result of {@link findTestsFor}. */
export interface TestsForResult {
	symbolName: string;
	/** Where the symbol was declared, or null when unresolved. */
	declarationLocation: { file: string; line: number } | null;
	tests: TestForHit[];
	/** Human-readable reason the result is empty/partial, or null on success. */
	error: string | null;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Files matching this pattern are treated as tests.
 * Matches `*.test.ts`, `*.test.tsx`, `*.spec.js`, …
 */
const TEST_FILE_RE = /\.(test|spec)\.(tsx?|jsx?)$/;

/** Backward-scan budget for test block detection (lines). */
const SCAN_BUDGET = 200;

/** LSP language ids whose clients may provide test call hierarchies. */
const SCAN_LANGUAGES: readonly string[] = ["typescript", "javascript", "csharp"];

const DESCRIBE_RE = /^\s*(describe|describe\.each|describe\.only|describe\.skip)\s*\((['"`])(.*?)\2/;
const IT_RE = /^\s*(it|test|it\.each|test\.each|it\.only|test\.only|it\.skip|test\.skip)\s*\((['"`])(.*?)\2/;
const CSHARP_FILE_RE = /\.cs$/i;
const CSHARP_TEST_ATTRIBUTE_RE =
	/\[\s*(?:Test|UnityTest|TestFixture|Fact|Theory|TestMethod)\s*(?:\]|\()|\[\s*(?:TestCase|TestCaseSource)\s*(?:\]|\()/;
const CSHARP_METHOD_TEST_ATTRIBUTE_RE =
	/\[\s*(?:Test|UnityTest|Fact|Theory|TestMethod)\s*(?:\]|\()|\[\s*(?:TestCase|TestCaseSource)\s*(?:\]|\()/;
const CSHARP_METHOD_RE =
	/^\s*(?:(?:public|private|protected|internal|static|async|virtual|override|sealed|new|partial|extern|unsafe)\s+)*(?:[A-Za-z_][A-Za-z0-9_.]*(?:\s*<[^>{}]+>)?(?:\s*\[\])?\??)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{}]+>)?\s*\(/;
const CSHARP_CLASS_RE = /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

// LSP error code for "method not found". Used to detect servers that don't
// implement call hierarchy.
const LSP_METHOD_NOT_FOUND = -32601;

// ---------------------------------------------------------------------------
// Helpers (exported for testing)
// ---------------------------------------------------------------------------

/** Returns true for a conventional JS test path or attributed C# source. */
export function isTestFile(uriOrPath: string, fileContent: string | readonly string[] = ""): boolean {
	if (TEST_FILE_RE.test(uriOrPath)) return true;
	if (!CSHARP_FILE_RE.test(uriOrPath)) return false;
	if (typeof fileContent === "string") return CSHARP_TEST_ATTRIBUTE_RE.test(fileContent);
	return fileContent.some(line => CSHARP_TEST_ATTRIBUTE_RE.test(line));
}

/**
 * Walk backward from `callerLine` (1-based) through `fileLines` to find
 * the nearest enclosing describe/it/test block. Returns null if no
 * marker is found within {@link SCAN_BUDGET} lines.
 *
 * IT_RE is checked before DESCRIBE_RE so that, when both could match a
 * line, the more-specific test boundary wins.
 */
export function findEnclosingTestBlock(fileLines: string[], callerLine: number): TestEnclosingBlock | null {
	if (fileLines.length === 0) return null;
	const startIdx = Math.min(callerLine - 1, fileLines.length - 1);
	const limit = Math.max(0, startIdx - SCAN_BUDGET);
	for (let i = startIdx; i >= limit; i--) {
		const line = fileLines[i] ?? "";
		const itMatch = IT_RE.exec(line);
		if (itMatch) {
			const head = itMatch[1] ?? "";
			const kind: "it" | "test" = head.startsWith("test") ? "test" : "it";
			return { kind, name: itMatch[3] ?? "", line: i + 1 };
		}
		const describeMatch = DESCRIBE_RE.exec(line);
		if (describeMatch) {
			return { kind: "describe", name: describeMatch[3] ?? "", line: i + 1 };
		}
	}
	return null;
}

/**
 * Walk backward from a C# caller to the nearest method decorated with a test
 * attribute, then label it with the nearest enclosing class declaration.
 */
export function findEnclosingCSharpTestBlock(fileLines: string[], callerLine: number): TestEnclosingBlock | null {
	if (fileLines.length === 0) return null;
	const startIdx = Math.min(callerLine - 1, fileLines.length - 1);
	const limit = Math.max(0, startIdx - SCAN_BUDGET);
	for (let i = startIdx; i >= limit; i--) {
		const rawLine = fileLines[i] ?? "";
		const signatureLine = rawLine.replace(/^\s*(?:\[[^\]]+\]\s*)+/, "");
		const methodMatch = CSHARP_METHOD_RE.exec(signatureLine);
		if (!methodMatch || !hasCSharpTestMethodAttribute(fileLines, i, limit)) continue;

		const methodName = methodMatch[1] ?? "";
		for (let classIdx = i - 1; classIdx >= limit; classIdx--) {
			const classMatch = CSHARP_CLASS_RE.exec(fileLines[classIdx] ?? "");
			if (classMatch) {
				return { kind: "test", name: `${classMatch[1] ?? ""}.${methodName}`, line: i + 1 };
			}
		}
	}
	return null;
}

function hasCSharpTestMethodAttribute(fileLines: string[], methodIdx: number, limit: number): boolean {
	const methodLine = fileLines[methodIdx] ?? "";
	if (CSHARP_METHOD_TEST_ATTRIBUTE_RE.test(methodLine)) return true;
	for (let i = methodIdx - 1; i >= limit; i--) {
		const line = fileLines[i] ?? "";
		if (line.trim() === "" || /^\s*\/\//.test(line)) continue;
		if (!/^\s*\[/.test(line)) return false;
		if (CSHARP_METHOD_TEST_ATTRIBUTE_RE.test(line)) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Find direct test callers of `name` via one-hop incoming call hierarchy.
 *
 * @param cwd  Working directory (reserved for future per-workspace LSP routing;
 *             currently iterates all active TypeScript, JavaScript, and C# clients).
 * @param name Symbol name to resolve via `workspace/symbol` (exact match).
 *
 * @returns A {@link TestsForResult}. `error` is non-null when the symbol
 *          cannot be resolved or the LSP server does not implement call
 *          hierarchy; `tests` is empty in those cases.
 */
export async function findTestsFor(cwd: string, name: string): Promise<TestsForResult> {
	void cwd; // routing hook; per-cwd LSP scoping lands later.

	const clients = collectClients();
	if (clients.length === 0) {
		return {
			symbolName: name,
			declarationLocation: null,
			tests: [],
			error: "no active typescript/javascript/csharp LSP clients",
		};
	}

	const symbols = await resolveSymbol(clients, name);
	if (symbols.length === 0) {
		return { symbolName: name, declarationLocation: null, tests: [], error: "symbol not found" };
	}

	// Pick the first exact-name match. Callers wanting Class#method
	// disambiguation should pre-narrow the query.
	const first = symbols[0];
	if (!first) {
		return { symbolName: name, declarationLocation: null, tests: [], error: "symbol not found" };
	}
	const { client, symbol } = first;
	const declarationLocation = {
		file: uriToFile(symbol.location.uri),
		line: symbol.location.range.start.line + 1,
	};

	const items = await prepareCallHierarchy(client, symbol.location.uri, symbol.location.range.start);
	if (items === null) {
		return { symbolName: name, declarationLocation, tests: [], error: "call hierarchy unsupported" };
	}
	if (items.length === 0) {
		return { symbolName: name, declarationLocation, tests: [], error: null };
	}

	const fileCache = new Map<string, string[] | null>();
	const callers: Array<{ uri: string; line: number }> = [];
	for (const item of items) {
		const calls = await incomingCalls(client, item);
		if (calls === null) {
			return { symbolName: name, declarationLocation, tests: [], error: "call hierarchy unsupported" };
		}
		for (const call of calls) {
			const fromUri = call.from.uri;
			const firstRange = call.fromRanges[0];
			if (!firstRange) continue;
			if (!isTestFile(fromUri)) {
				if (!CSHARP_FILE_RE.test(fromUri)) continue;
				const lines = await readLinesCached(uriToFile(fromUri), fileCache);
				if (lines === null || !isTestFile(fromUri, lines)) continue;
			}
			callers.push({ uri: fromUri, line: firstRange.start.line + 1 });
		}
	}

	callers.sort((a, b) => {
		const fileCmp = a.uri.localeCompare(b.uri);
		return fileCmp !== 0 ? fileCmp : a.line - b.line;
	});

	const tests: TestForHit[] = [];
	for (const caller of callers) {
		const filePath = uriToFile(caller.uri);
		const lines = await readLinesCached(filePath, fileCache);
		const block =
			lines === null
				? null
				: CSHARP_FILE_RE.test(filePath)
					? findEnclosingCSharpTestBlock(lines, caller.line)
					: findEnclosingTestBlock(lines, caller.line);
		tests.push({ file: filePath, callerLine: caller.line, enclosingBlock: block });
	}

	return { symbolName: name, declarationLocation, tests, error: null };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function collectClients(): LspClient[] {
	const seen = new Set<LspClient>();
	const out: LspClient[] = [];
	for (const lang of SCAN_LANGUAGES) {
		for (const client of getClientByLanguage(lang)) {
			if (seen.has(client)) continue;
			seen.add(client);
			out.push(client);
		}
	}
	return out;
}

async function resolveSymbol(
	clients: readonly LspClient[],
	name: string,
): Promise<Array<{ client: LspClient; symbol: SymbolInformation }>> {
	const out: Array<{ client: LspClient; symbol: SymbolInformation }> = [];
	for (const client of clients) {
		try {
			const result = (await sendRequest(client, "workspace/symbol", { query: name })) as SymbolInformation[] | null;
			if (!result) continue;
			for (const sym of result) {
				// workspace/symbol is fuzzy; keep exact-name hits only.
				if (sym.name === name) out.push({ client, symbol: sym });
			}
		} catch (err) {
			logger.debug("findTestsFor: workspace/symbol failed", { name, error: serializeError(err) });
		}
	}
	return out;
}

async function prepareCallHierarchy(
	client: LspClient,
	uri: string,
	position: Position,
): Promise<CallHierarchyPrepareResponse> {
	try {
		const result = (await sendRequest(client, "textDocument/prepareCallHierarchy", {
			textDocument: { uri },
			position,
		})) as CallHierarchyPrepareResponse;
		return result ?? [];
	} catch (err) {
		if (isUnsupportedMethod(err)) return null;
		logger.debug("findTestsFor: prepareCallHierarchy failed", { uri, error: serializeError(err) });
		return [];
	}
}

async function incomingCalls(client: LspClient, item: CallHierarchyItem): Promise<CallHierarchyIncomingCallsResponse> {
	try {
		const result = (await sendRequest(client, "callHierarchy/incomingCalls", {
			item,
		})) as CallHierarchyIncomingCall[] | null;
		return result ?? [];
	} catch (err) {
		if (isUnsupportedMethod(err)) return null;
		logger.debug("findTestsFor: incomingCalls failed", { error: serializeError(err) });
		return [];
	}
}

function isUnsupportedMethod(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const e = err as { code?: number; message?: string };
	if (e.code === LSP_METHOD_NOT_FOUND) return true;
	const msg = e.message ?? "";
	return /method not found|unsupported/i.test(msg);
}

function serializeError(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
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
