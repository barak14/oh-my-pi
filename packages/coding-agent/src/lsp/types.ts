import { type } from "@oh-my-pi/omptype";
import { TOOL_TIMEOUTS } from "../tools/tool-timeouts";

// =============================================================================
// Tool Schema
// =============================================================================

export const lspSchema = type({
	action: type.enumerated(
		"diagnostics",
		"definition",
		"references",
		"hover",
		"symbols",
		"rename",
		"rename_file",
		"code_actions",
		"type_definition",
		"implementation",
		"status",
		"reload",
		"capabilities",
		"request",
		"protocol",
		"graph",
		"tests_for",
		"fetch_section",
		"extract_code_blocks",
		"frontmatter_query",
		"how_used",
		"changed_symbols",
		"call_sites_with_arg",
		"sepolicy_analyze",
		"find_class",
		"find_service",
		"find_module",
		"build_deps",
		"build_graph",
		"inspect",
		"call_hierarchy",
		"type_hierarchy",
	),
	"file?": type("string").describe("file path or source path for rename_file"),
	"line?": type("number").describe("line number (1-indexed)"),
	"symbol?": type("string").describe("symbol substring on the line"),
	"query?": type("string").describe("search query or code-action selector"),
	"new_name?": type("string").describe("new symbol name or destination path"),
	"apply?": type("boolean").describe("apply edits"),
	"timeout?": type.number
		.atLeast(TOOL_TIMEOUTS.lsp.min)
		.atMost(TOOL_TIMEOUTS.lsp.max)
		.describe("Timeout in seconds (default 20; range 5–300)."),
	"severity?": type
		.enumerated("error", "warning", "info", "hint")
		.describe(
			"Minimum severity for action=diagnostics: error is strictest; warning also includes errors; info includes errors and warnings; hint includes all diagnostics.",
		),
	"code?": type("string").describe(
		"Comma-separated exact diagnostic codes or prefix* globs for action=diagnostics. Obsolete usage: CS0612,CS0618,CS0619. Unused private members: IDE0051,IDE0052.",
	),
	"deprecated?": type("boolean").describe(
		"Keep only diagnostics tagged Deprecated for action=diagnostics (for example, deprecated TypeScript APIs).",
	),
	"payload?": type("string").describe("json-encoded request params"),
	"name?": type("string").describe(
		"Protocol family name for action=protocol (one of: 'jni', 'hidl', 'grpc', 'aidl', 'unity'); for action=frontmatter_query, substring match against the `name` frontmatter field (case-insensitive).",
	),
	"mode?": type("string").describe(
		"Protocol-specific mode for action=protocol. jni/hidl: 'declaration' | 'implementations'. grpc: 'declaration' | 'implementations' | 'callSites' | 'consumers'. aidl: 'declaration' | 'implementations' | 'callSites'. unity: 'script' | 'usages'.",
	),
	"target?": type("string").describe(
		"Protocol target for action=protocol (e.g. 'package.Class.method' for jni, 'pkg@1.0::IName' or 'IName' for hidl, 'pkg.sub.ServiceName' or 'ServiceName' for grpc, 'pkg.sub.IName' or 'IName' for aidl).",
	),
	"method?": type("string").describe(
		"RPC or method name. action=protocol name=grpc mode=callSites (required) or mode=consumers (optional, comma-separated for multi-method filter; the runner splits on commas and trims). action=protocol name=aidl mode=callSites (required) or mode=implementations (optional — narrows to overrides of that specific method). action=protocol name=unity mode=usages (optional when target is Class.method or a bare method).",
	),
	"focal?": type("string").describe(
		"Focal point for action=graph: symbol name, file:line[:col], or graphify node id.",
	),
	"heading?": type("string").describe("Heading path for action=fetch_section, e.g. 'H1 > H2 > H3'."),
	"direction?": type("string").describe(
		"Hierarchy direction. action=call_hierarchy: 'in' | 'out' (default 'in'). action=type_hierarchy: 'super' | 'sub' | 'both' (default 'both').",
	),
	"depth?": type("number").describe(
		"BFS depth. action=graph, call_hierarchy, or type_hierarchy: default 2, max 5. action=build_deps / build_graph: default 2, capped 1–8.",
	),
	"kinds?": type("string[]").describe(
		"Edge-kind filter. action=graph aliases: call, contain, import, type, use, semantic, rationale, '*'. action=build_graph values: 'static', 'shared', 'whole_static', 'header', 'gradle', 'maven', 'source'. Default: extracted-structural for graph; all seven for build_graph.",
	),
	"lang?": type("string").describe(
		"Language tag filter for action=extract_code_blocks (e.g. 'bash', 'json'); omit to return all blocks.",
	),
	"type?": type("string").describe("Filter by frontmatter `type` field exact-match (action=frontmatter_query)."),
	"field?": type("string").describe(
		"Filter by frontmatter field presence (action=frontmatter_query): match files where this frontmatter field is set.",
	),
	"with_context?": type("boolean | number").describe(
		"Include surrounding context with `references` results. `true` defaults to ±2 lines (cap 5). For markdown targets emits citing-prose blocks; for code emits ±N source lines.",
	),
	"classify?": type("boolean").describe(
		"Tag each `references` hit `read | write | def | call` (heuristic source-text classifier).",
	),
	"base?": type("string").describe("Git ref for `action: changed_symbols` (default: `origin/main`, fallback `main`)."),
	"sample_size?": type("number").describe(
		"Maximum representative call sites to return for `action: how_used` (default 3, capped 10).",
	),
	"arg_index?": type("number").describe("Argument position to extract for action=call_sites_with_arg (0-indexed)."),
	"value_filter?": type("string").describe(
		"Restrict action=call_sites_with_arg results to literal/named-constant args whose value equals this.",
	),
	"tsconfig?": type("string").describe(
		"Tsconfig path override for action=call_sites_with_arg (defaults to workspace-root tsconfig.json).",
	),
	"text?": type("string").describe(
		"Raw avc denial log lines (logcat / dmesg / audit.log) to analyze (action=sepolicy_analyze).",
	),
});

export type LspParams = typeof lspSchema.infer;

export interface LspToolDetails {
	serverName?: string;
	action: string;
	success: boolean;
	request?: LspParams;
}

// =============================================================================
// Core LSP Protocol Types
// =============================================================================

export interface Position {
	line: number;
	character: number;
}

export interface Range {
	start: Position;
	end: Position;
}

/** `TextDocumentSyncKind`: 0 none, 1 full document, 2 incremental. */
export type TextDocumentSyncKind = 0 | 1 | 2;

/**
 * One entry of a `textDocument/didChange` payload. `range` is omitted only for
 * servers advertising full-document sync; incremental servers require it.
 */
export interface TextDocumentContentChangeEvent {
	range?: Range;
	text: string;
}

export interface Location {
	uri: string;
	range: Range;
}

export interface LocationLink {
	originSelectionRange?: Range;
	targetUri: string;
	targetRange: Range;
	targetSelectionRange: Range;
}

// =============================================================================
// Call and Type Hierarchy
// =============================================================================

export interface CallHierarchyItem {
	name: string;
	kind: number;
	uri: string;
	range: Range;
	selectionRange: Range;
	tags?: number[];
	detail?: string;
	data?: unknown;
}

export interface CallHierarchyPrepareParams {
	textDocument: TextDocumentIdentifier;
	position: Position;
}

export type CallHierarchyPrepareResponse = CallHierarchyItem[] | null;

export interface CallHierarchyIncomingCall {
	from: CallHierarchyItem;
	fromRanges: Range[];
}

export interface CallHierarchyIncomingCallsParams {
	item: CallHierarchyItem;
}

export type CallHierarchyIncomingCallsResponse = CallHierarchyIncomingCall[] | null;

export interface CallHierarchyOutgoingCall {
	to: CallHierarchyItem;
	fromRanges: Range[];
}

export interface CallHierarchyOutgoingCallsParams {
	item: CallHierarchyItem;
}

export type CallHierarchyOutgoingCallsResponse = CallHierarchyOutgoingCall[] | null;

export interface TypeHierarchyItem {
	name: string;
	kind: number;
	uri: string;
	range: Range;
	selectionRange: Range;
	tags?: number[];
	detail?: string;
	data?: unknown;
}

export interface TypeHierarchyPrepareParams {
	textDocument: TextDocumentIdentifier;
	position: Position;
}

export type TypeHierarchyPrepareResponse = TypeHierarchyItem[] | null;

export interface TypeHierarchySupertypesParams {
	item: TypeHierarchyItem;
}

export type TypeHierarchySupertypesResponse = TypeHierarchyItem[] | null;

export interface TypeHierarchySubtypesParams {
	item: TypeHierarchyItem;
}

export type TypeHierarchySubtypesResponse = TypeHierarchyItem[] | null;

// =============================================================================
// Diagnostics
// =============================================================================

export type DiagnosticSeverity = 1 | 2 | 3 | 4; // error, warning, info, hint

export interface DiagnosticRelatedInformation {
	location: Location;
	message: string;
}

export interface Diagnostic {
	range: Range;
	severity?: DiagnosticSeverity;
	code?: string | number;
	codeDescription?: { href: string };
	source?: string;
	message: string;
	tags?: number[];
	relatedInformation?: DiagnosticRelatedInformation[];
	data?: unknown;
}

export interface PublishedDiagnostics {
	diagnostics: Diagnostic[];
	version: number | null;
	/**
	 * {@link LspClient.diagnosticsEpoch} at the time this entry was stored. An
	 * entry whose epoch trails the client's is *unvalidated*: the server has
	 * since announced (`workspace/diagnostic/refresh`) that its analysis moved
	 * under us, so this snapshot may describe a world that no longer exists.
	 * Matters for `interFileDependencies` servers (rust-analyzer, Roslyn LS),
	 * where a document's own version matching proves nothing about the files
	 * its diagnostics actually depend on.
	 */
	epoch: number;
}

export interface PublishDiagnosticsParams {
	uri: string;
	diagnostics: Diagnostic[];
	version?: number | null;
}

// =============================================================================
// Text Edits
// =============================================================================

export interface TextEdit {
	range: Range;
	newText: string;
	insertTextFormat?: 1 | 2;
}

export interface AnnotatedTextEdit extends TextEdit {
	annotationId?: string;
}

export interface TextDocumentIdentifier {
	uri: string;
}

export interface VersionedTextDocumentIdentifier extends TextDocumentIdentifier {
	version: number | null;
}

export interface OptionalVersionedTextDocumentIdentifier extends TextDocumentIdentifier {
	version?: number | null;
}

export interface TextDocumentEdit {
	textDocument: OptionalVersionedTextDocumentIdentifier;
	edits: (TextEdit | AnnotatedTextEdit)[];
}

// =============================================================================
// Resource Operations
// =============================================================================

export interface CreateFileOptions {
	overwrite?: boolean;
	ignoreIfExists?: boolean;
}

export interface CreateFile {
	kind: "create";
	uri: string;
	options?: CreateFileOptions;
}

export interface RenameFileOptions {
	overwrite?: boolean;
	ignoreIfExists?: boolean;
}

export interface RenameFile {
	kind: "rename";
	oldUri: string;
	newUri: string;
	options?: RenameFileOptions;
}

export interface DeleteFileOptions {
	recursive?: boolean;
	ignoreIfNotExists?: boolean;
}

export interface DeleteFile {
	kind: "delete";
	uri: string;
	options?: DeleteFileOptions;
}

export type DocumentChange = TextDocumentEdit | CreateFile | RenameFile | DeleteFile;

export interface WorkspaceEdit {
	changes?: Record<string, TextEdit[]>;
	documentChanges?: DocumentChange[];
	changeAnnotations?: Record<string, { label: string; needsConfirmation?: boolean; description?: string }>;
}

// =============================================================================
// Code Actions
// =============================================================================

export type CodeActionKind =
	| "quickfix"
	| "refactor"
	| "refactor.extract"
	| "refactor.inline"
	| "refactor.rewrite"
	| "source"
	| "source.organizeImports"
	| "source.fixAll"
	| string;

export interface Command {
	title: string;
	command: string;
	arguments?: unknown[];
}

export interface CodeAction {
	title: string;
	kind?: CodeActionKind;
	diagnostics?: Diagnostic[];
	isPreferred?: boolean;
	disabled?: { reason: string };
	edit?: WorkspaceEdit;
	command?: Command;
	data?: unknown;
}

export interface CodeActionContext {
	diagnostics: Diagnostic[];
	only?: CodeActionKind[];
	triggerKind?: 1 | 2; // Invoked = 1, Automatic = 2
}

// =============================================================================
// Symbols
// =============================================================================

export type SymbolKind =
	| 1 // File
	| 2 // Module
	| 3 // Namespace
	| 4 // Package
	| 5 // Class
	| 6 // Method
	| 7 // Property
	| 8 // Field
	| 9 // Constructor
	| 10 // Enum
	| 11 // Interface
	| 12 // Function
	| 13 // Variable
	| 14 // Constant
	| 15 // String
	| 16 // Number
	| 17 // Boolean
	| 18 // Array
	| 19 // Object
	| 20 // Key
	| 21 // Null
	| 22 // EnumMember
	| 23 // Struct
	| 24 // Event
	| 25 // Operator
	| 26; // TypeParameter

export const SYMBOL_KIND_NAMES: Record<SymbolKind, string> = {
	1: "File",
	2: "Module",
	3: "Namespace",
	4: "Package",
	5: "Class",
	6: "Method",
	7: "Property",
	8: "Field",
	9: "Constructor",
	10: "Enum",
	11: "Interface",
	12: "Function",
	13: "Variable",
	14: "Constant",
	15: "String",
	16: "Number",
	17: "Boolean",
	18: "Array",
	19: "Object",
	20: "Key",
	21: "Null",
	22: "EnumMember",
	23: "Struct",
	24: "Event",
	25: "Operator",
	26: "TypeParameter",
};

export interface DocumentSymbol {
	name: string;
	detail?: string;
	kind: SymbolKind;
	tags?: number[];
	deprecated?: boolean;
	range: Range;
	selectionRange: Range;
	children?: DocumentSymbol[];
}

export interface SymbolInformation {
	name: string;
	kind: SymbolKind;
	tags?: number[];
	deprecated?: boolean;
	location: Location;
	containerName?: string;
}

// =============================================================================
// Hover
// =============================================================================

export interface MarkupContent {
	kind: "plaintext" | "markdown";
	value: string;
}

export type MarkedString = string | { language: string; value: string };

export interface Hover {
	contents: MarkupContent | MarkedString | MarkedString[];
	range?: Range;
}

// =============================================================================
// Linter Client Interface
// =============================================================================

/**
 * Interface for linter/formatter clients.
 * Can be implemented using LSP protocol or CLI tools.
 */
export interface LinterClient {
	/** Format file content. Returns formatted content. */
	format(filePath: string, content: string): Promise<string>;

	/** Get diagnostics for a file. Content should already be written to disk. */
	lint(filePath: string, signal?: AbortSignal): Promise<Diagnostic[]>;

	/** Dispose of any resources (e.g., LSP connection) */
	dispose?(): void;
}

/** Factory function to create a LinterClient */
export type LinterClientFactory = (config: ServerConfig, cwd: string) => LinterClient;

// =============================================================================
// Server Configuration
// =============================================================================

export interface ServerCapabilities {
	flycheck?: boolean;
	ssr?: boolean;
	expandMacro?: boolean;
	runnables?: boolean;
	relatedTests?: boolean;
}

export interface ServerConfig {
	command: string;
	args?: string[];
	fileTypes: string[];
	/** LSP language identifier sent in didOpen; inferred from the file path when omitted. */
	languageId?: string;
	rootMarkers: string[];
	initOptions?: Record<string, unknown>;
	settings?: Record<string, unknown>;
	disabled?: boolean;
	/** Per-server warmup timeout in milliseconds. Overrides the global WARMUP_TIMEOUT_MS for this server during startup. */
	warmupTimeoutMs?: number;
	/**
	 * Per-server overrides for rust-analyzer workspace-ready polling. When omitted, the module
	 * defaults are used. Primarily a tuning/test seam to bound the multi-second settle window.
	 */
	workspaceReadyTimings?: {
		timeoutMs?: number;
		pollMs?: number;
		settleMs?: number;
		statusRequestTimeoutMs?: number;
	};
	/**
	 * Selection priority for {@link getServersForFile} ordering (default 0).
	 * Higher wins; ties keep linters-last then config insertion order.
	 */
	priority?: number;
	/**
	 * Notifications sent immediately after the `initialized` notification.
	 * String param values support workspace-token interpolation:
	 * - `${SOLUTION_URI}` — URI of the first `*.sln`/`*.slnx` at the workspace root.
	 * - `${PROJECT_URIS}` — URIs of workspace `*.csproj` files, resolved only
	 *   when NO solution file exists (fallback semantics; the one real
	 *   consumer, Roslyn LS, must receive `solution/open` OR `project/open`,
	 *   never both).
	 * A notification whose tokens cannot be resolved is skipped.
	 */
	postInitNotifications?: Array<{ method: string; params: unknown }>;
	/**
	 * Server notification method signaling project/solution readiness (e.g.
	 * Roslyn's `workspace/projectInitializationComplete`). When set, project
	 * readiness defers to this notification (bounded by a 30s cap) instead of
	 * `$/progress` quiescence.
	 */
	readyNotification?: string;
	capabilities?: ServerCapabilities;
	/** If true, this is a linter/formatter server (e.g., Biome) - used only for diagnostics/actions, not type intelligence */
	isLinter?: boolean;
	/** Resolved absolute path to the command binary (set during config loading) */
	resolvedCommand?: string;
	/**
	 * Custom linter client factory. If provided, creates a custom client instead of using LSP.
	 * The client handles format/lint operations. Useful for tools with buggy LSP implementations.
	 */
	createClient?: LinterClientFactory;
	/**
	 * Spawn the server process in an isolated scratch working directory (under
	 * omp's cache dir) instead of the workspace root. The workspace is still
	 * conveyed to the server via `rootUri`/`rootPath`/`workspaceFolders` in the
	 * `initialize` request, so navigation and diagnostics are unaffected.
	 *
	 * Set for servers whose toolchain writes artifacts into `process.cwd()`.
	 * Roslyn LS is the motivating case: its MSBuild design-time build host
	 * dumps timestamped `LanguageServerDesignTimeBuild-*.binlog` directories
	 * into `Directory.GetCurrentDirectory()`, which pollutes the user's repo
	 * (and multiplies under csproj churn / crash-restart loops) when the
	 * process CWD is the workspace root.
	 */
	spawnInScratchCwd?: boolean;
}

// =============================================================================
// Transport
// =============================================================================

/** Minimal write sink for the server-bound byte stream (satisfied by `Bun.FileSink` and the mux socket adapter). */
export interface LspWriteSink {
	write(data: string | Uint8Array): number | Promise<number>;
	flush(): number | void | Promise<number | void>;
}

/**
 * Byte transport carrying one LSP JSON-RPC link. Structurally satisfied by
 * `ptree.ChildProcess<"pipe">` (local server spawn) and by the socket adapter
 * in `mux/daemon.ts` (broker-shared server). `exited` may reject (ptree kill).
 */
export interface LspTransport {
	readonly stdin: LspWriteSink;
	readonly stdout: ReadableStream<Uint8Array>;
	readonly exited: Promise<number>;
	readonly exitCode: number | null;
	readonly pid?: number;
	/** Present and true on broker-shared mux links; `lsp reload` uses it to request a shared-server restart. */
	readonly sharedMux?: boolean;
	kill(): void;
	peekStderr(): string;
}

// =============================================================================
// Client State
// =============================================================================

export interface OpenFile {
	version: number;
	languageId: string;
	/**
	 * `Bun.hash` of the last text sent (didOpen/didChange). Lets `syncContent`
	 * skip re-syncing identical content: servers skip rebuilding unchanged
	 * documents and never republish diagnostics, so a redundant didChange after
	 * clearing `client.diagnostics` would permanently drop the last snapshot.
	 */
	contentHash?: bigint;
	/**
	 * End position of the text last sent to the server, in UTF-16 units. Used to
	 * express a whole-document replacement as a ranged edit for servers that
	 * only accept incremental `textDocument/didChange` events.
	 */
	end?: Position;
}

export interface PendingRequest {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
	method: string;
}

export interface LspServerCapabilities {
	renameProvider?: boolean | { prepareProvider?: boolean };
	codeActionProvider?: boolean | { resolveProvider?: boolean };
	hoverProvider?: boolean;
	definitionProvider?: boolean;
	referencesProvider?: boolean;
	documentSymbolProvider?: boolean;
	workspaceSymbolProvider?: boolean;
	callHierarchyProvider?: boolean | Record<string, unknown>;
	typeHierarchyProvider?: boolean | Record<string, unknown>;
	diagnosticProvider?: boolean | { workspaceDiagnostics?: boolean; interFileDependencies?: boolean };
	/** Number shorthand (`TextDocumentSyncKind`) or the options object form. */
	textDocumentSync?: TextDocumentSyncKind | { openClose?: boolean; change?: TextDocumentSyncKind };
	[key: string]: unknown;
}

export interface LspClient {
	name: string;
	cwd: string;
	config: ServerConfig;
	proc: LspTransport;
	/** Isolated scratch working directory the process was spawned in (set only
	 *  when `config.spawnInScratchCwd`); removed on process exit. */
	scratchCwd?: string;
	requestId: number;
	diagnostics: Map<string, PublishedDiagnostics>;
	diagnosticsVersion: number;
	/**
	 * Monotone counter bumped whenever the server tells us its diagnostic
	 * results are invalid (`workspace/diagnostic/refresh`). Distinct from
	 * {@link diagnosticsVersion}, which counts *arrivals* and is satisfied by a
	 * publish for any unrelated URI; this counts *invalidations* and is the only
	 * signal that a version-matched entry has gone bad through a sibling file.
	 */
	diagnosticsEpoch: number;
	/** Dynamic capability registrations keyed by the server-provided registration ID. */
	dynamicCapabilityRegistrations?: Map<string, string>;
	/** True once the server has pushed any `textDocument/publishDiagnostics`.
	 *  Pull-capable servers that never push (Roslyn LS) are pulled eagerly. */
	hasReceivedPushDiagnostics: boolean;
	/** Per-URI `resultId` cache for pull diagnostics (`textDocument/diagnostic`
	 *  and `workspace/diagnostic` `previousResultIds`). */
	pullResultIds: Map<string, string>;
	openFiles: Map<string, OpenFile>;
	pendingRequests: Map<number | string, PendingRequest>;
	messageBuffer: Uint8Array;
	isReading: boolean;
	/** Lifecycle state: "connecting" until initialize completes, then "ready"; "error" on init failure or reader death. */
	status: "connecting" | "ready" | "error";
	/** Set once `status` first reaches "ready". Never unset — distinguishes an
	 *  unexpected crash of a working server (counts toward crash-loop backoff)
	 *  from an init failure (handled by the separate init-failure negative cache). */
	reachedReady?: boolean;
	/** Set by the graceful-shutdown path before it kills the process, so the
	 *  exit handler treats it as intentional (no crash log, no backoff count). */
	intentionalExit?: boolean;
	serverCapabilities?: LspServerCapabilities;
	lastActivity: number;
	/** Serializes outbound JSON-RPC writes to the server process. */
	writeQueue: Promise<void>;
	/** Tracks active work-done progress tokens from the server */
	activeProgressTokens: Set<string | number>;
	/** Resolves when the server's initial project loading completes (or after timeout) */
	projectLoaded: Promise<void>;
	/** Call to signal that project loading has completed */
	resolveProjectLoaded: () => void;
}

// =============================================================================
// JSON-RPC Protocol Types
// =============================================================================

/** JSON-RPC request/response identifier accepted by LSP peers. */
export type LspJsonRpcId = number | string;

export interface LspJsonRpcRequest {
	jsonrpc: "2.0";
	id: LspJsonRpcId;
	method: string;
	params: unknown;
}

export interface LspJsonRpcResponse {
	jsonrpc: "2.0";
	id?: LspJsonRpcId;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export interface LspJsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}
