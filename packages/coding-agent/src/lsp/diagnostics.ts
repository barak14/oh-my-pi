import * as fs from "node:fs";
import path from "node:path";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { formatPathRelativeToCwd } from "../tools/path-utils";
import { throwIfAborted } from "../tools/tool-errors";
import {
	getOrCreateClient,
	pullDocumentDiagnostics,
	pullWorkspaceDiagnostics,
	sendRequest,
	supportsDocumentDiagnostics,
	supportsWorkspacePullDiagnostics,
	waitForProjectLoaded,
} from "./client";
import { getLinterClient } from "./clients";
import { hasRootMarkerAncestor } from "./config";
import { applyTextEditsToString } from "./edits";
import { resolveFormatOptions } from "./format-options";
import type { PreEditBaseline } from "./new-only-filter";
import { buildPerServerPreEditIndex, subtractPreEditForServer } from "./new-only-filter";
import { isProjectAwareLspServer } from "./servers";
import type {
	Diagnostic,
	Location,
	LocationLink,
	LspClient,
	Position,
	PublishedDiagnostics,
	ServerConfig,
	TextEdit,
} from "./types";
import {
	fileToUri,
	formatDiagnostic,
	formatDiagnosticsSummary,
	formatGroupedDiagnosticMessages,
	formatLocation,
	readLocationContext,
	sortDiagnostics,
	uriToFile,
} from "./utils";

const DIAGNOSTIC_MESSAGE_LIMIT = 50;
export const SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS = 3000;
export const BATCH_DIAGNOSTICS_WAIT_TIMEOUT_MS = 400;
const DIAGNOSTICS_POLL_MS = 100;
const DIAGNOSTICS_SETTLE_MS = 250;
/** How long a push+pull server may stay silent before the wait issues a
 *  single validating pull (push remains the primary trigger). */
export const PULL_FALLBACK_AFTER_MS = 750;
/**
 * How long the edit/write writethrough blocks inline waiting for fresh
 * diagnostics before handing slow servers off to the deferred late-injection
 * channel. Keeps the common fast-server case inline while letting an edit
 * return promptly when a server (e.g. a large-monorepo tsserver) is slow to
 * publish fresh diagnostics.
 */
export const INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS = 500;
/**
 * Inner per-server diagnostics wait budget for the background/deferred fetch.
 * Longer than the inline cap (and the old 3s default) so a slow server still
 * delivers late instead of giving up before it ever publishes.
 */
export const DEFERRED_DIAGNOSTICS_WAIT_TIMEOUT_MS = 12_000;
/**
 * Extra wall-clock headroom granted to each per-server diagnostics pipeline on
 * top of its diagnostics wait budget. The pipeline includes client creation
 * (spawn + initialize), project load, and custom linter runs — steps that have
 * no own deadline when the caller passes a user-abort-only signal (the edit
 * tool does exactly that: `sendRequest` skips its default timeout whenever a
 * signal is present). A wedged server or hung linter subprocess then blocks
 * the edit forever, and because the edit tool is `exclusive`, every later edit
 * queues behind it (issue #4910). This grace period turns that infinite hang
 * into a bounded skip: the slow server is dropped from this round's results
 * and the edit returns.
 */
export const DIAGNOSTICS_PIPELINE_GRACE_MS = 10_000;
export const MAX_GLOB_DIAGNOSTIC_TARGETS = 20;
export interface DiagnosticFilterOptions {
	severity?: "error" | "warning" | "info" | "hint";
	code?: string;
	deprecated?: boolean;
}

const DIAGNOSTIC_SEVERITY_THRESHOLDS: Record<NonNullable<DiagnosticFilterOptions["severity"]>, number> = {
	error: 1,
	warning: 2,
	info: 3,
	hint: 4,
};

/** Apply agent-requested diagnostic filters without depending on push or pull provenance. */
export function filterDiagnostics(diagnostics: Diagnostic[], filters: DiagnosticFilterOptions): Diagnostic[] {
	if (filters.severity === undefined && filters.code === undefined && filters.deprecated !== true) {
		return diagnostics;
	}

	const maximumSeverity =
		filters.severity === undefined ? undefined : DIAGNOSTIC_SEVERITY_THRESHOLDS[filters.severity];
	const codeMatchers = filters.code
		?.split(",")
		.map(entry => entry.trim())
		.filter(entry => entry.length > 0);

	return diagnostics.filter(diagnostic => {
		if (maximumSeverity !== undefined && (diagnostic.severity ?? 1) > maximumSeverity) return false;
		if (codeMatchers && codeMatchers.length > 0) {
			if (diagnostic.code === undefined) return false;
			const diagnosticCode = String(diagnostic.code);
			const matches = codeMatchers.some(matcher =>
				matcher.endsWith("*") ? diagnosticCode.startsWith(matcher.slice(0, -1)) : diagnosticCode === matcher,
			);
			if (!matches) return false;
		}
		return filters.deprecated !== true || diagnostic.tags?.includes(2) === true;
	});
}

export const WORKSPACE_SYMBOL_LIMIT = 200;
export const PROJECT_INDEXED_ACTIONS: ReadonlySet<string> = new Set([
	"definition",
	"type_definition",
	"implementation",
	"references",
	"rename",
	"hover",
]);

const RUST_WORKSPACE_MARKERS = ["Cargo.toml", "rust-analyzer.toml"] as const;

export function hasRustWorkspaceAncestor(filePath: string): boolean {
	let dir = path.dirname(filePath);
	while (true) {
		for (const marker of RUST_WORKSPACE_MARKERS) {
			if (fs.existsSync(path.join(dir, marker))) {
				return true;
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return false;
		}
		dir = parent;
	}
}

export function limitDiagnosticMessages(messages: string[]): string[] {
	if (messages.length <= DIAGNOSTIC_MESSAGE_LIMIT) {
		return messages;
	}
	return messages.slice(0, DIAGNOSTIC_MESSAGE_LIMIT);
}

/**
 * TS codes that only fire because the file sits outside any project — no
 * tsconfig, so no `module`/`target`/`types` and no node_modules to resolve
 * against. Suppressed for orphan files only (see
 * {@link filterOrphanProjectDiagnostics}); inside a project every one of these
 * is a real finding and renders verbatim.
 *
 * Codes come in pairs — "install the types" and "…and add them to the `types`
 * field" — so a half-listed family leaks the other half (2867 was listed
 * without 2868, which is what a `Bun.*` scratch script actually emits).
 */
const ORPHAN_TYPESCRIPT_PROJECT_DIAGNOSTIC_CODES: Record<number, true> = {
	// top-level await with no module/target configured. Deliberately NOT here:
	// 1308 ("only allowed within async functions") and 2311 ("Cannot find name
	// 'await'") — those describe the code, not the missing config, and a scratch
	// file that hits them is genuinely broken.
	1375: true,
	1378: true,
	// unresolved module specifiers
	2307: true,
	2792: true,
	// missing ambient globals: node pair, then bun pair
	2580: true,
	2591: true,
	2867: true,
	2868: true,
};

function diagnosticCodeNumber(diagnostic: Diagnostic): number | null {
	if (typeof diagnostic.code === "number") return diagnostic.code;
	if (typeof diagnostic.code === "string" && /^\d+$/.test(diagnostic.code)) return Number(diagnostic.code);
	return null;
}
function isTypeScriptProjectDiagnostic(serverName: string, diagnostic: Diagnostic): boolean {
	if (diagnostic.source !== "typescript" && !serverName.toLowerCase().includes("typescript")) {
		return false;
	}
	const code = diagnosticCodeNumber(diagnostic);
	return code !== null && ORPHAN_TYPESCRIPT_PROJECT_DIAGNOSTIC_CODES[code] === true;
}

function filterOrphanProjectDiagnostics(
	absolutePath: string,
	serverName: string,
	serverConfig: ServerConfig,
	diagnostics: Diagnostic[],
): Diagnostic[] {
	if (!serverConfig.rootMarkers.length || hasRootMarkerAncestor(absolutePath, serverConfig.rootMarkers)) {
		return diagnostics;
	}
	return diagnostics.filter(diagnostic => !isTypeScriptProjectDiagnostic(serverName, diagnostic));
}

/**
 * rust-analyzer's `unlinked-file`: a `.rs` file that no `mod` declaration
 * reaches. Fires on every newly created Rust module, since the declaration
 * lands in a separate follow-up edit to a different file.
 *
 * Matched on `code`, never on message text — the wording differs across
 * rust-analyzer builds ("This file is not included in any crates" vs "...not
 * included anywhere in the module tree") while the code is stable.
 */
const UNLINKED_FILE_DIAGNOSTIC_CODE = "unlinked-file";

/**
 * Rewrite `unlinked-file` into one actionable line.
 *
 * Not suppressed, despite reading like noise on a file the agent just created:
 * rust-analyzer emits NO other diagnostics for an unlinked file — it never
 * type-checks it — so dropping this leaves the write reporting a bare `OK` for
 * a file nothing validated. Only `messages` reach the model, so the
 * consequence has to live in the message itself.
 *
 * What is dropped is the boilerplate: two sentences of prose plus advice to
 * edit `rust-analyzer.diagnostics.disabled`, replaced by the `mod` line that
 * actually fixes it (`foo/mod.rs` is declared as `mod foo;`, not `mod mod;`).
 */
export function rewriteUnlinkedFileDiagnostics(absolutePath: string, diagnostics: Diagnostic[]): Diagnostic[] {
	if (!diagnostics.some(d => d.code === UNLINKED_FILE_DIAGNOSTIC_CODE)) return diagnostics;
	const parsed = path.parse(absolutePath);
	const modName = parsed.name === "mod" ? path.basename(parsed.dir) : parsed.name;
	return diagnostics.map(d =>
		d.code === UNLINKED_FILE_DIAGNOSTIC_CODE
			? {
					...d,
					message: `Not in the module tree yet, so rust-analyzer does not analyze this file (no type errors will be reported for it): add \`mod ${modName};\` to the parent module.`,
				}
			: d,
	);
}

const LOCATION_CONTEXT_LINES = 1;
export const REFERENCE_CONTEXT_LIMIT = 50;
/** Breadth gates for the `Next: lsp graph(...)` trailer on wide references results. */
export const WIDE_REFERENCES_HITS = 50;
export const WIDE_REFERENCES_FILES = 10;

export const REFERENCES_RETRY_COUNT = 2;
export const REFERENCES_RETRY_DELAY_MS = 250;

function comparePosition(a: Position, b: Position): number {
	return a.line === b.line ? a.character - b.character : a.line - b.line;
}

function rangeContainsPosition(range: Location["range"], position: Position): boolean {
	return comparePosition(range.start, position) <= 0 && comparePosition(position, range.end) <= 0;
}

export function isOnlyQueriedDeclaration(locations: Location[], uri: string, position: Position): boolean {
	return locations.length === 1 && locations[0]?.uri === uri && rangeContainsPosition(locations[0].range, position);
}

export function normalizeLocationResult(
	result: Location | Location[] | LocationLink | LocationLink[] | null,
): Location[] {
	if (!result) return [];
	const raw = Array.isArray(result) ? result : [result];
	return raw.flatMap(loc => {
		if ("uri" in loc) {
			return [loc as Location];
		}
		if ("targetUri" in loc) {
			const link = loc as LocationLink;
			return [{ uri: link.targetUri, range: link.targetSelectionRange ?? link.targetRange }];
		}
		return [];
	});
}

export async function formatLocationWithContext(location: Location, cwd: string): Promise<string> {
	const header = `  ${formatLocation(location, cwd)}`;
	const context = await readLocationContext(
		uriToFile(location.uri),
		location.range.start.line + 1,
		LOCATION_CONTEXT_LINES,
	);
	if (context.length === 0) {
		return header;
	}
	return `${header}\n${context.map(lineText => `    ${lineText}`).join("\n")}`;
}

interface WaitForDiagnosticsOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	minVersion?: number;
	expectedDocumentVersion?: number;
	/**
	 * Quiescence window (ms). typescript-language-server never echoes the document
	 * version (issue #983) and emits diagnostics from several sources at different
	 * times, so there is no single "complete, version-matched" publish to gate on.
	 * When the server does not exact-version-match, accept the latest publish only
	 * after no newer one has arrived for this long, letting an in-flight pre-edit
	 * publish be superseded by the fresh one.
	 */
	settleMs?: number;
	/**
	 * Treat an unvalidated cache entry as no answer at all.
	 *
	 * The default accept path proves freshness two ways, and both are proofs
	 * about *this* document: `minVersion` (a publish arrived since we asked) and
	 * `expectedDocumentVersion` (the server echoed our exact content version).
	 * Neither survives an `interFileDependencies` server, where a sibling file's
	 * edit changes this file's diagnostics without touching its version — and
	 * `client.diagnosticsVersion` is client-global, so a publish for an unrelated
	 * URI satisfies `minVersion` on its own.
	 *
	 * Callers holding no proof of their own (an explicit read of a file this
	 * session never edited) set this to force one round-trip against the server
	 * before trusting the store. Costs one `textDocument/diagnostic`, answered
	 * cheaply with `kind: "unchanged"` when nothing actually moved.
	 */
	requireValidation?: boolean;
}

export async function waitForDiagnostics(
	client: LspClient,
	uri: string,
	options: WaitForDiagnosticsOptions = {},
): Promise<Diagnostic[]> {
	const {
		timeoutMs = 3000,
		signal,
		minVersion,
		expectedDocumentVersion,
		settleMs = DIAGNOSTICS_SETTLE_MS,
		requireValidation = false,
	} = options;
	const start = Date.now();
	const deadline = start + timeoutMs;
	let settledRef: PublishedDiagnostics | undefined;
	let settledAt = 0;
	const canPull = supportsDocumentDiagnostics(client);
	let pulled = false;
	// Pull eagerly when the store cannot answer for itself:
	//  - pull-model servers (Roslyn LS) never push, so waiting yields nothing;
	//  - the server disowned its results via `workspace/diagnostic/refresh`, so
	//    whatever is cached predates an invalidation it told us about;
	//  - the caller holds no freshness proof (see `requireValidation`).
	// Otherwise push stays the trigger and one fallback pull validates silence.
	const cached = client.diagnostics.get(uri);
	const staleEpoch = cached !== undefined && cached.epoch !== client.diagnosticsEpoch;
	if (canPull && (!client.hasReceivedPushDiagnostics || staleEpoch || requireValidation)) {
		pulled = true;
		await pullDocumentDiagnostics(client, uri, signal, Math.min(Math.max(timeoutMs, 3_000), 10_000));
	}
	while (Date.now() < deadline) {
		throwIfAborted(signal);
		const versionOk = minVersion === undefined || client.diagnosticsVersion > minVersion;
		const published = client.diagnostics.get(uri);
		// An entry the server has since disowned is not an answer, however well
		// its document version matches — the version describes this file, the
		// invalidation came from another one.
		const epochOk = published !== undefined && published.epoch === client.diagnosticsEpoch;
		if (published && versionOk && epochOk) {
			// Server honored our exact document version → authoritative, accept now.
			if (expectedDocumentVersion !== undefined && published.version === expectedDocumentVersion) {
				return published.diagnostics;
			}
			// Unversioned/mismatched publish: wait for the stream to go quiet so an
			// in-flight publish for the pre-edit content is superseded by the fresh one.
			if (published !== settledRef) {
				settledRef = published;
				settledAt = Date.now();
			} else if (Date.now() - settledAt >= settleMs) {
				return published.diagnostics;
			}
		} else if (!pulled && canPull && Date.now() - start >= PULL_FALLBACK_AFTER_MS) {
			// Push+pull server that stayed silent (or stale): validate via one pull.
			pulled = true;
			await pullDocumentDiagnostics(client, uri, signal, Math.max(1_000, timeoutMs - (Date.now() - start)));
			continue;
		}

		await Bun.sleep(Math.min(DIAGNOSTICS_POLL_MS, Math.max(0, deadline - Date.now())));
	}

	const versionOk = minVersion === undefined || client.diagnosticsVersion > minVersion;
	const published = client.diagnostics.get(uri);
	if (published && versionOk) {
		return published.diagnostics;
	}
	throwIfAborted(signal);
	return [];
}

/** Cap on per-file sections rendered from a workspace diagnostics pull. */
export const MAX_WORKSPACE_PULL_FILES = 50;

/**
 * Workspace diagnostics via LSP pull (`workspace/diagnostic`) across live
 * clients advertising workspace pull support (e.g. Roslyn LS). Feeds the
 * shared per-client store, applies agent-requested filters post-collection,
 * and renders per-file sections. Returns null when no live client supports
 * workspace pull or every pull failed — callers fall back to build-tool
 * diagnostics.
 */
export async function collectWorkspacePullDiagnostics(
	cwd: string,
	liveClients: readonly LspClient[],
	filters: DiagnosticFilterOptions,
	signal?: AbortSignal,
): Promise<string | null> {
	const capable = liveClients.filter(client => supportsWorkspacePullDiagnostics(client));
	if (capable.length === 0) return null;
	const byFile = new Map<string, Diagnostic[]>();
	const serverNames: string[] = [];
	for (const client of capable) {
		throwIfAborted(signal);
		const touched = await pullWorkspaceDiagnostics(client, signal);
		if (touched === null) continue;
		serverNames.push(path.basename(client.config.command));
		for (const uri of touched) {
			const published = client.diagnostics.get(uri);
			if (!published || published.diagnostics.length === 0) continue;
			const rel = formatPathRelativeToCwd(uriToFile(uri), cwd);
			const bucket = byFile.get(rel);
			if (bucket) bucket.push(...published.diagnostics);
			else byFile.set(rel, [...published.diagnostics]);
		}
	}
	if (serverNames.length === 0) return null;
	const header = `Workspace diagnostics (LSP pull; servers: ${serverNames.join(", ")})`;
	const sections: string[] = [];
	let filesWithIssues = 0;
	for (const rel of Array.from(byFile.keys()).sort()) {
		const filtered = filterDiagnostics(byFile.get(rel) ?? [], filters);
		if (filtered.length === 0) continue;
		filesWithIssues += 1;
		if (filesWithIssues > MAX_WORKSPACE_PULL_FILES) continue;
		sortDiagnostics(filtered);
		sections.push(`${rel}: ${formatDiagnosticsSummary(filtered)}`);
		sections.push(formatGroupedDiagnosticMessages(filtered.map(diagnostic => formatDiagnostic(diagnostic, rel))));
	}
	if (filesWithIssues === 0) {
		return `${header}: no issues`;
	}
	const lines = [`${header}:`, ...sections];
	if (filesWithIssues > MAX_WORKSPACE_PULL_FILES) {
		lines.push(
			`[…${filesWithIssues - MAX_WORKSPACE_PULL_FILES} more file(s) with issues elided — narrow with severity/code filters]`,
		);
	}
	return lines.join("\n");
}

/** Result from getDiagnosticsForFile */
export interface FileDiagnosticsResult {
	/** Name of the LSP server used (if available) */
	server?: string;
	/** Formatted diagnostic messages */
	messages: string[];
	/** Summary string (e.g., "2 error(s), 1 warning(s)") */
	summary: string;
	/** Whether there are any errors (severity 1) */
	errored: boolean;
	/** Whether the file was formatted */
	formatter?: FileFormatResult;
	/**
	 * Number of pre-edit diagnostics that were suppressed by the NEW-only
	 * filter (when caller supplied a `preEditBaseline`). Useful for
	 * surfacing "(N pre-existing suppressed)" in the model's view so the
	 * model knows the file isn't necessarily clean — only the edit's
	 * blast radius is being shown.
	 */
	suppressedCount?: number;
	/**
	 * Per-importer diagnostics — fired when importer fan-out is enabled.
	 * Each entry is one file that imports the edited file (TS/JS only in
	 * v1) along with its current diagnostic set. Useful blast-radius signal
	 * for catching downstream regressions invisible to per-file diagnostics.
	 *
	 * Disable via OMP_LSP_IMPORTER_FANOUT=false. Capped at 10 importers per
	 * edit; widen via OMP_LSP_IMPORTER_FANOUT_MAX=N.
	 *
	 * v1 limitation: importer diagnostics are NOT NEW-only filtered — they
	 * surface the importer's full current diagnostic set. Pre-edit baselines
	 * for importers require pre-sync discovery, which is expensive on large
	 * workspaces. Revisit when the model reports importer noise.
	 */
	importers?: ImporterDiagnostics[];
	/** Importers whose diagnostic identity set is unchanged since the last
	 *  surfaced edit (ledger-collapsed; messages omitted). */
	importersUnchanged?: string[];
	/** Importers that previously reported diagnostics and no longer do
	 *  (reported once, then dropped from the ledger). */
	importersFixed?: string[];
	/** Servers with active $/progress work at answer time — diagnostics may
	 *  be incomplete; they refresh automatically (no reload needed). */
	indexing?: string[];
}

/** One importer's diagnostic set, surfaced under FileDiagnosticsResult.importers. */
export interface ImporterDiagnostics {
	/** Workspace-relative path of the importer file. */
	file: string;
	/** Formatted diagnostic messages from the LSP server(s) for this importer. */
	messages: string[];
	/** True if any diagnostic is severity=error. */
	errored: boolean;
}
export type ServerVersionMap = Map<string, number>;

interface GetDiagnosticsForFileOptions {
	signal?: AbortSignal;
	minVersions?: ServerVersionMap;
	expectedDocumentVersions?: ServerVersionMap;
	/**
	 * Pre-edit diagnostic baseline. When supplied, post-edit diagnostics
	 * matching the baseline (same `(code, normalizedMessage)` and within
	 * ±DIFF_LINE_FUZZ lines) are suppressed — the result surfaces only
	 * diagnostics introduced by the edit. Captured via
	 * {@link capturePreEditDiagnostics} before writethrough syncs new content.
	 */
	preEditBaseline?: PreEditBaseline;
	/** Per-server wait budget (ms). Defaults to {@link SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS}. */
	timeoutMs?: number;
	/**
	 * Hard wall-clock bound (ms) for each server's whole pipeline (client init,
	 * project load, linting, diagnostics wait). Defaults to the wait budget plus
	 * {@link DIAGNOSTICS_PIPELINE_GRACE_MS}. Exposed as a test seam.
	 */
	pipelineBudgetMs?: number;
}

/**
 * Capture current diagnostic versions for all LSP servers.
 * Call this BEFORE syncing content to detect stale diagnostics later.
 */
export async function captureDiagnosticVersions(
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	initTimeoutMs?: number,
	signal?: AbortSignal,
): Promise<ServerVersionMap> {
	const versions = new Map<string, number>();
	await Promise.allSettled(
		servers.map(async ([serverName, serverConfig]) => {
			if (serverConfig.createClient) return;
			const client = await getOrCreateClient(serverConfig, cwd, initTimeoutMs, signal);
			versions.set(serverName, client.diagnosticsVersion);
		}),
	);
	return versions;
}

export async function captureOpenFileVersions(
	absolutePath: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
): Promise<ServerVersionMap> {
	const uri = fileToUri(absolutePath);
	const versions = new Map<string, number>();
	await Promise.allSettled(
		servers.map(async ([serverName, serverConfig]) => {
			const client = await getOrCreateClient(serverConfig, cwd, undefined, signal);
			const version = client.openFiles.get(uri)?.version;
			if (version !== undefined) {
				versions.set(serverName, version);
			}
		}),
	);
	return versions;
}
/**
 * Capture the pre-edit diagnostic baseline for a file across all LSP servers.
 *
 * Reads each LSP client's currently-published diagnostics for the file's URI
 * and builds a per-server `(code, normalizedMessage)` → [startLines] index.
 * Pass the result to {@link getDiagnosticsForFile} via `preEditBaseline` so
 * the post-edit diagnostic set is filtered to only NEW entries.
 *
 * Linter servers (`createClient`) are skipped — they compute diagnostics
 * on-demand via `lint()` rather than pushing them to `client.diagnostics`,
 * so a true pre-edit baseline would require re-running the linter pre-edit
 * (expensive). Linter diagnostics flow through unfiltered for v1.
 *
 * Disable via `OMP_LSP_NEW_ONLY=false` — caller can fast-path skip the
 * baseline capture entirely. We honour the env var here as a defensive
 * default in case a caller forgets the gate at the call site.
 */
export async function capturePreEditDiagnostics(
	absolutePath: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
): Promise<PreEditBaseline> {
	const baseline: PreEditBaseline = new Map();
	if (process.env.OMP_LSP_NEW_ONLY === "false") {
		return baseline;
	}
	const uri = fileToUri(absolutePath);
	await Promise.allSettled(
		servers.map(async ([serverName, serverConfig]) => {
			if (serverConfig.createClient) return;
			const client = await getOrCreateClient(serverConfig, cwd);
			const published = client.diagnostics.get(uri);
			if (published && published.diagnostics.length > 0) {
				// Same rewrite the post-edit set gets: the baseline keys on
				// `(code, normalizedMessage)`, so indexing the raw message here
				// would stop matching and re-report the note on every later edit.
				baseline.set(
					serverName,
					buildPerServerPreEditIndex(rewriteUnlinkedFileDiagnostics(absolutePath, published.diagnostics)),
				);
			}
		}),
	);
	return baseline;
}

/**
 * Get diagnostics for a file using LSP or custom linter client.
 *
 * @param absolutePath - Absolute path to the file
 * @param cwd - Working directory for LSP config resolution
 * @param servers - Servers to query diagnostics for
 * @param minVersions - Minimum diagnostic versions per server (to detect stale results)
 * @returns Diagnostic results or undefined if no servers
 */
export async function getDiagnosticsForFile(
	absolutePath: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	options: GetDiagnosticsForFileOptions = {},
): Promise<FileDiagnosticsResult | undefined> {
	const { signal, minVersions, expectedDocumentVersions, preEditBaseline, timeoutMs } = options;
	if (servers.length === 0) {
		return undefined;
	}
	const waitBudgetMs = timeoutMs ?? SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS;
	const pipelineBudgetMs = options.pipelineBudgetMs ?? waitBudgetMs + DIAGNOSTICS_PIPELINE_GRACE_MS;

	const uri = fileToUri(absolutePath);
	const relPath = formatPathRelativeToCwd(absolutePath, cwd);
	const allDiagnostics: Diagnostic[] = [];
	const serverNames: string[] = [];

	// Wait for diagnostics from all servers in parallel. Each server's whole
	// pipeline is wrapped in a hard wall-clock bound: the caller's signal is
	// typically user-abort-only (never fires on its own), and both `sendRequest`
	// during client init (no default timeout when a signal is present) and
	// custom `LinterClient.lint` (no signal at all) can otherwise block forever
	// on a wedged server (issue #4910). A server that overruns its budget is
	// rejected by `untilAborted`, lands as a rejected `allSettled` entry, and is
	// simply skipped for this round — the edit still returns.
	const results = await Promise.allSettled(
		servers.map(([serverName, serverConfig]) => {
			const budgetSignal = AbortSignal.timeout(pipelineBudgetMs);
			const boundSignal = signal ? AbortSignal.any([signal, budgetSignal]) : budgetSignal;
			return untilAborted(boundSignal, async () => {
				throwIfAborted(boundSignal);
				// Use custom linter client if configured
				if (serverConfig.createClient) {
					const linterClient = getLinterClient(serverName, serverConfig, cwd);
					const diagnostics = await linterClient.lint(absolutePath, boundSignal);
					return { serverName, serverConfig, diagnostics, indexing: false };
				}

				// Default: use LSP
				const client = await getOrCreateClient(serverConfig, cwd, undefined, boundSignal);
				throwIfAborted(boundSignal);
				if (isProjectAwareLspServer(serverConfig)) {
					await waitForProjectLoaded(client, boundSignal);
					throwIfAborted(boundSignal);
				}
				// Content already synced + didSave sent, wait for fresh diagnostics
				const minVersion = minVersions?.get(serverName);
				const expectedDocumentVersion = expectedDocumentVersions?.get(serverName);
				const diagnostics = await waitForDiagnostics(client, uri, {
					timeoutMs: waitBudgetMs,
					signal: boundSignal,
					minVersion,
					expectedDocumentVersion,
				});
				return { serverName, serverConfig, diagnostics, indexing: client.activeProgressTokens.size > 0 };
			});
		}),
	);

	let totalSuppressed = 0;
	const indexingServers: string[] = [];
	for (const result of results) {
		if (result.status === "fulfilled") {
			const { serverName, serverConfig, diagnostics } = result.value;
			serverNames.push(serverName);
			if (result.value.indexing) indexingServers.push(serverName);
			const filtered = rewriteUnlinkedFileDiagnostics(
				absolutePath,
				filterOrphanProjectDiagnostics(absolutePath, serverName, serverConfig, diagnostics),
			);
			if (preEditBaseline) {
				const { kept, suppressed } = subtractPreEditForServer(filtered, preEditBaseline.get(serverName));
				totalSuppressed += suppressed;
				allDiagnostics.push(...kept);
			} else {
				allDiagnostics.push(...filtered);
			}
		}
	}

	if (serverNames.length === 0) {
		return undefined;
	}

	if (allDiagnostics.length === 0) {
		return {
			server: serverNames.join(", "),
			messages: [],
			summary: totalSuppressed > 0 ? `OK (${totalSuppressed} pre-existing suppressed)` : "OK",
			errored: false,
			suppressedCount: totalSuppressed > 0 ? totalSuppressed : undefined,
			indexing: indexingServers.length > 0 ? indexingServers : undefined,
		};
	}

	// Deduplicate diagnostics by range + message (different servers might report similar issues)
	const seen = new Set<string>();
	const uniqueDiagnostics: Diagnostic[] = [];
	for (const d of allDiagnostics) {
		const key = `${d.range.start.line}:${d.range.start.character}:${d.range.end.line}:${d.range.end.character}:${d.message}`;
		if (!seen.has(key)) {
			seen.add(key);
			uniqueDiagnostics.push(d);
		}
	}

	sortDiagnostics(uniqueDiagnostics);
	const formatted = uniqueDiagnostics.map(d => formatDiagnostic(d, relPath));
	const limited = limitDiagnosticMessages(formatted);
	const baseSummary = formatDiagnosticsSummary(uniqueDiagnostics);
	const summary = totalSuppressed > 0 ? `${baseSummary} (${totalSuppressed} pre-existing suppressed)` : baseSummary;
	const hasErrors = uniqueDiagnostics.some(d => d.severity === 1);

	return {
		server: serverNames.join(", "),
		messages: limited,
		summary,
		errored: hasErrors,
		suppressedCount: totalSuppressed > 0 ? totalSuppressed : undefined,
		indexing: indexingServers.length > 0 ? indexingServers : undefined,
	};
}

export enum FileFormatResult {
	UNCHANGED = "unchanged",
	FORMATTED = "formatted",
}

/**
 * Format content using LSP or custom linter client.
 *
 * @param absolutePath - Absolute path (for URI)
 * @param content - Content to format
 * @param cwd - Working directory for LSP config resolution
 * @param servers - Servers to try formatting with
 * @returns Formatted content, or original if no formatter available
 */
export async function formatContent(
	absolutePath: string,
	content: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
): Promise<string> {
	if (servers.length === 0) {
		return content;
	}

	const uri = fileToUri(absolutePath);

	for (const [serverName, serverConfig] of servers) {
		try {
			throwIfAborted(signal);
			// Use custom linter client if configured
			if (serverConfig.createClient) {
				const linterClient = getLinterClient(serverName, serverConfig, cwd);
				return await linterClient.format(absolutePath, content);
			}

			// Default: use LSP
			const client = await getOrCreateClient(serverConfig, cwd, undefined, signal);
			throwIfAborted(signal);

			const caps = client.serverCapabilities;
			if (!caps?.documentFormattingProvider) {
				continue;
			}

			// Request formatting (content already synced)
			const edits = (await sendRequest(
				client,
				"textDocument/formatting",
				{
					textDocument: { uri },
					options: resolveFormatOptions(absolutePath, content),
				},
				signal,
			)) as TextEdit[] | null;

			if (!edits || edits.length === 0) {
				return content;
			}

			// Apply edits in-memory and return
			return applyTextEditsToString(content, edits);
		} catch {}
	}

	return content;
}
