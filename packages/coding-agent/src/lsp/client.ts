import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getLspScratchDir, hashPath, isEnoent, logger, postmortem, ptree, untilAborted } from "@oh-my-pi/pi-utils";
import { MessageFramer } from "../jsonrpc/message-framing";
import { ToolAbortError, throwIfAborted } from "../tools/tool-errors";
import { applyWorkspaceEdit, type ExecutedWorkspaceChange } from "./edits";
import { shutdownAllWatchers } from "./graph/watcher";
import { getLspmuxCommand, isLspmuxSupported } from "./lspmux";
import { connectSharedLspTransport } from "./mux/daemon";
import type {
	Diagnostic,
	LspClient,
	LspJsonRpcId,
	LspJsonRpcNotification,
	LspJsonRpcRequest,
	LspJsonRpcResponse,
	LspTransport,
	LspWriteSink,
	Position,
	PublishDiagnosticsParams,
	ServerConfig,
	TextDocumentContentChangeEvent,
	TextDocumentSyncKind,
	WorkspaceEdit,
} from "./types";
import { detectLanguageId, EquivalentUriMap, fileToUri, uriToFile } from "./utils";

// =============================================================================
// Client State
// =============================================================================

const clients = new Map<string, LspClient>();
const clientLocks = new Map<string, Promise<LspClient>>();
const fileOperationLocks = new Map<string, Promise<void>>();

interface TrackedServerState {
	name: string;
	cwd: string;
	fileTypes: string[];
	detail: string | null;
}

/** Starting and failed clients remain queryable without publishing them as usable clients. */
const startingServers = new Map<string, TrackedServerState>();
const failedServers = new Map<string, TrackedServerState>();

/** Negative cache of recent init failures so a broken server fails fast instead of re-spawning per call. */
const INIT_FAILURE_BACKOFF_MS = 3 * 60 * 1000;
const initFailures = new Map<string, { at: number; message: string }>();
const READER_EXIT_GRACE_MS = 100;

/** Monotonic suffix ensuring each isolated-CWD client gets a distinct scratch
 *  dir, so a crash-restart or a second omp process on the same workspace never
 *  shares (and wipes) another live server's working directory. */
let scratchCwdSeq = 0;

/** Post-ready crash-loop backoff. A server that reaches "ready" then dies
 *  unexpectedly is recorded here (timestamps per client key). Once
 *  {@link CRASH_LOOP_THRESHOLD} crashes fall inside the rolling
 *  {@link CRASH_LOOP_WINDOW_MS} window, `getOrCreateClient` fails fast instead
 *  of re-spawning — each re-spawn otherwise triggers a full project reload, so
 *  a crash-looping server (e.g. Roslyn LS choking on a large solution) would
 *  hammer the machine. Timestamps age out of the window, so the server is
 *  retried automatically once it stops dying. Init failures are tracked
 *  separately by {@link initFailures}. */
const CRASH_LOOP_WINDOW_MS = 10 * 60 * 1000;
const CRASH_LOOP_THRESHOLD = 3;
const crashHistory = new Map<string, number[]>();

// Idle timeout configuration (disabled by default)
let idleTimeoutMs: number | null = null;
let idleCheckInterval: NodeJS.Timeout | null = null;
const IDLE_CHECK_INTERVAL_MS = 60 * 1000;

// Broker-shared server mode (one language server per project shared by every
// omp instance through the LSP mux daemon). Off by default so embedders and
// tests that drive getOrCreateClient directly never touch the daemon broker;
// the SDK turns it on from the `lsp.shared` setting at session creation.
let sharedLspEnabled = false;

/** Enable or disable attaching to broker-shared language servers. */
export function setSharedLspEnabled(enabled: boolean): void {
	sharedLspEnabled = enabled;
}

/**
 * Configure the idle timeout for LSP clients.
 * @param ms - Timeout in milliseconds, or null/undefined to disable
 */
export function setIdleTimeout(ms: number | null | undefined): void {
	idleTimeoutMs = ms ?? null;

	if (idleTimeoutMs && idleTimeoutMs > 0) {
		startIdleChecker();
	} else {
		stopIdleChecker();
	}
}

/**
 * Whether a client may be reaped by the idle checker.
 *
 * A client with in-flight requests is *busy*, never idle. `lastActivity` is
 * stamped when a request is written, not while it is outstanding, so a single
 * request that runs longer than the idle timeout used to look like silence:
 * the checker tore the client down mid-flight and `shutdownClientInstance`
 * rejected the caller's still-pending promise with "LSP client shutdown"
 * (issue #8390). Requests that settle refresh `lastActivity`, so a client
 * becomes eligible again only after the final one lands and the full idle
 * window then elapses.
 *
 * Exported for tests; the idle checker is the only production caller.
 */
export function isIdleClient(client: LspClient, now: number, timeoutMs: number): boolean {
	if (client.pendingRequests.size > 0) return false;
	return now - client.lastActivity > timeoutMs;
}

function startIdleChecker(): void {
	if (idleCheckInterval) return;
	idleCheckInterval = setInterval(() => {
		if (!idleTimeoutMs) return;
		const now = Date.now();
		for (const [key, client] of Array.from(clients.entries())) {
			if (isIdleClient(client, now, idleTimeoutMs)) {
				void shutdownClient(key);
			}
		}
	}, IDLE_CHECK_INTERVAL_MS);
}

function stopIdleChecker(): void {
	if (idleCheckInterval) {
		clearInterval(idleCheckInterval);
		idleCheckInterval = null;
	}
}

// =============================================================================
// Client Capabilities
// =============================================================================

const CLIENT_CAPABILITIES = {
	textDocument: {
		synchronization: {
			didSave: true,
			dynamicRegistration: false,
			willSave: false,
			willSaveWaitUntil: false,
		},
		hover: {
			contentFormat: ["markdown", "plaintext"],
			dynamicRegistration: false,
		},
		definition: {
			dynamicRegistration: false,
			linkSupport: true,
		},
		typeDefinition: {
			dynamicRegistration: false,
			linkSupport: true,
		},
		implementation: {
			dynamicRegistration: false,
			linkSupport: true,
		},
		references: {
			dynamicRegistration: false,
		},
		documentSymbol: {
			dynamicRegistration: false,
			hierarchicalDocumentSymbolSupport: true,
			symbolKind: {
				valueSet: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
			},
		},
		rename: {
			dynamicRegistration: false,
			prepareSupport: true,
		},
		codeAction: {
			dynamicRegistration: false,
			codeActionLiteralSupport: {
				codeActionKind: {
					valueSet: [
						"quickfix",
						"refactor",
						"refactor.extract",
						"refactor.inline",
						"refactor.rewrite",
						"source",
						"source.organizeImports",
						"source.fixAll",
					],
				},
			},
			resolveSupport: {
				properties: ["edit"],
			},
		},
		formatting: {
			dynamicRegistration: false,
		},
		rangeFormatting: {
			dynamicRegistration: false,
		},
		publishDiagnostics: {
			relatedInformation: true,
			versionSupport: true,
			tagSupport: { valueSet: [1, 2] },
			codeDescriptionSupport: true,
			dataSupport: true,
		},
		diagnostic: {
			dynamicRegistration: true,
			relatedDocumentSupport: false,
		},
		callHierarchy: {
			dynamicRegistration: false,
		},
		typeHierarchy: {
			dynamicRegistration: false,
		},
	},
	window: {
		workDoneProgress: true,
	},
	workspace: {
		applyEdit: true,
		workspaceEdit: {
			documentChanges: true,
			resourceOperations: ["create", "rename", "delete"],
			failureHandling: "abort",
		},
		configuration: true,
		workspaceFolders: true,
		// Required for servers to send `workspace/diagnostic/refresh`. Without it
		// an `interFileDependencies` server (rust-analyzer) silently drops the
		// only notification that a sibling file invalidated our cached results.
		diagnostics: {
			refreshSupport: true,
		},
		symbol: {
			dynamicRegistration: false,
			symbolKind: {
				valueSet: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
			},
		},
		fileOperations: {
			dynamicRegistration: false,
			willCreate: false,
			didCreate: false,
			willRename: true,
			didRename: true,
			willDelete: false,
			didDelete: false,
		},
	},
};

/** LSP `FileChangeType` values for workspace/didChangeWatchedFiles notifications. */
export enum FileChangeType {
	Created = 1,
	Changed = 2,
	Deleted = 3,
}

/** Filesystem change authored by the harness and announced to active LSP clients. */
export interface WatchedFileChange {
	filePath: string;
	type: FileChangeType;
}

// =============================================================================
// LSP Message Protocol
// =============================================================================

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new ToolAbortError();
}

class LspDrainAbortError extends Error {
	constructor(readonly reason: Error) {
		super(reason.message);
		this.name = "LspDrainAbortError";
	}
}

async function writeMessage(
	sink: LspWriteSink,
	message: LspJsonRpcRequest | LspJsonRpcNotification | LspJsonRpcResponse,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) {
		throw abortReason(signal);
	}
	const content = JSON.stringify(message);
	const write = Promise.resolve(
		sink.write(`Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n${content}`),
	);
	// Attach before flush(): it may throw synchronously after write() returned a
	// rejected Promise, and leaving that rejection unobserved kills the host.
	void write.catch(() => {});
	const drain = Promise.all([write, Promise.resolve(sink.flush())]).then(() => {});
	if (!signal) {
		await drain;
		return;
	}
	// Either sink operation can block on the OS-level pipe drain when a live
	// server stops reading stdin. Race the combined drain against the caller's
	// signal so a wedged server surfaces as the tool's normal timeout/cancel.
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		signal.removeEventListener("abort", onAbort);
		// The underlying drain stays pending in the background; suppress its
		// eventual settlement so we do not surface an unhandled rejection.
		drain.catch(() => {});
		reject(new LspDrainAbortError(abortReason(signal)));
	};
	signal.addEventListener("abort", onAbort, { once: true });
	drain.then(
		() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		},
		(err: unknown) => {
			signal.removeEventListener("abort", onAbort);
			reject(err);
		},
	);
	await promise;
}

/**
 * Kill a client whose write queue is stuck (an aborted drain left a sink
 * operation pending, so subsequent writes queue behind the wedge forever).
 * Remove it from `clients` immediately so concurrent `getOrCreateClient`
 * callers do not grab the corpse before `proc.exited` cleans up.
 */
function teardownWedgedClient(client: LspClient): void {
	if (clients.get(client.name) === client) clients.delete(client.name);
	try {
		client.proc.kill();
	} catch {
		// process already gone or unkillable — the exit handler will finish cleanup.
	}
}

function queueWriteMessage(
	client: LspClient,
	message: LspJsonRpcRequest | LspJsonRpcNotification | LspJsonRpcResponse,
	signal?: AbortSignal,
): Promise<void> {
	const write = client.writeQueue.catch(() => {}).then(() => writeMessage(client.proc.stdin, message, signal));
	const result = write.catch((err: unknown) => {
		if (err instanceof LspDrainAbortError) {
			// Only an abort that raced this write's in-flight drain leaves
			// the sink pending. Pre-write aborts and queued caller timeouts
			// must not kill a healthy shared client.
			teardownWedgedClient(client);
			throw err.reason;
		}
		throw err;
	});
	client.writeQueue = result.catch(() => {});
	return result;
}

// =============================================================================
// Message Reader
// =============================================================================

/**
 * Start background message reader for a client.
 * Routes responses to pending requests and handles notifications.
 */
async function startMessageReader(client: LspClient): Promise<void> {
	if (client.isReading) return;
	client.isReading = true;

	const reader = (client.proc.stdout as ReadableStream<Uint8Array>).getReader();

	const framer = new MessageFramer(Buffer.from(client.messageBuffer));

	let readerFailed = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			framer.push(Buffer.from(value));

			// Drain every complete message currently buffered.
			for (const messageText of framer.drain(headerText => {
				// Non-protocol bytes on stdout (e.g. a wrapper script printing).
				// Drop past the bogus terminator and resync instead of stalling
				// on the same junk header forever.
				logger.warn("LSP framing resync: header block without Content-Length", {
					server: client.name,
					header: headerText.slice(0, 200),
				});
			})) {
				// A malformed message or a throwing server-request handler must not
				// kill the reader — later messages are still well-framed.
				try {
					const message: LspJsonRpcResponse | LspJsonRpcNotification = JSON.parse(messageText);

					// Route message. A JSON-RPC message carrying a `method` is always
					// server-originated: a request when it also has an `id`, a
					// notification otherwise. A message with only an `id` is a response
					// to one of our requests. Disambiguate on `method` FIRST: a
					// server's request ids live in its own id space and routinely
					// collide with our in-flight client request ids (e.g. a
					// basedpyright `workspace/configuration` pull arriving while a
					// `documentSymbol` request with the same id is pending). Matching
					// pending requests first would swallow that pull as a bogus
					// response -- dropping the config answer the server blocks on and
					// resolving our request with `undefined`, wedging the lazy
					// cold-start handshake (#3001).
					if ("method" in message) {
						if ("id" in message && message.id !== undefined) {
							// Server-initiated request: must be answered.
							await handleServerRequest(client, message as LspJsonRpcRequest);
						} else {
							// Server notification
							if (message.method === "textDocument/publishDiagnostics" && message.params) {
								const params = message.params as PublishDiagnosticsParams;
								client.diagnostics.set(params.uri, {
									diagnostics: params.diagnostics,
									version: params.version ?? null,
									epoch: client.diagnosticsEpoch,
								});
								client.diagnosticsVersion += 1;
								client.hasReceivedPushDiagnostics = true;
							} else if (message.method === "$/progress" && message.params) {
								const params = message.params as { token: string | number; value?: { kind?: string } };
								if (params.value?.kind === "begin") {
									client.activeProgressTokens.add(params.token);
								} else if (params.value?.kind === "end") {
									client.activeProgressTokens.delete(params.token);
									// Servers with an explicit readiness notification (e.g. Roslyn
									// LS) emit $/progress before the workspace is queryable —
									// readiness resolves on that notification (or its cap), never
									// on progress quiescence.
									if (client.activeProgressTokens.size === 0 && !client.config.readyNotification) {
										client.resolveProjectLoaded();
									}
								}
							} else if (client.config.readyNotification && message.method === client.config.readyNotification) {
								client.resolveProjectLoaded();
							}
						}
					} else if ("id" in message && message.id !== undefined) {
						// Response to one of our requests.
						const pending = client.pendingRequests.get(message.id);
						if (pending) {
							client.pendingRequests.delete(message.id);
							if ("error" in message && message.error) {
								// Include the JSON-RPC error code: `isMethodNotFoundError` matches
								// `-32601` by substring, so method-not-found is recognized even when
								// the server's message text is nonstandard (e.g. "Unknown request").
								const code = message.error.code;
								pending.reject(
									new Error(
										`LSP error${typeof code === "number" ? ` ${code}` : ""}: ${message.error.message}`,
									),
								);
							} else {
								pending.resolve(message.result);
							}
						}
					}
				} catch (err) {
					logger.warn("LSP message handling failed", {
						server: client.name,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}
	} catch (err) {
		readerFailed = true;
		// Connection closed or error - reject all pending requests
		for (const pending of Array.from(client.pendingRequests.values())) {
			pending.reject(new Error(`LSP connection closed: ${err}`));
		}
		client.pendingRequests.clear();
	} finally {
		// Persist any unparsed remainder so a restarted reader resumes mid-message.
		client.messageBuffer = framer.remainder();
		reader.releaseLock();
		client.isReading = false;
		if (!readerFailed && client.proc.exitCode === null) {
			await waitForExit(client, READER_EXIT_GRACE_MS);
		}
		// Reader exited while the server process is still alive (unrecoverable
		// read error or bad stream state): nothing will route responses anymore,
		// so tear the client down — the next call respawns instead of timing out.
		if (client.proc.exitCode === null) {
			client.status = "error";
			if (clients.get(client.name) === client) {
				clients.delete(client.name);
			}
			const teardownErr = new Error("LSP reader stopped; client torn down");
			for (const pending of client.pendingRequests.values()) {
				pending.reject(teardownErr);
			}
			client.pendingRequests.clear();
			client.resolveProjectLoaded();
			client.proc.kill();
		}
	}
}

/**
 * Build the workspace folder list advertised to the server. Identical shape
 * for `initialize` params and `workspace/workspaceFolders` server requests.
 */
function currentWorkspaceFolders(client: LspClient): Array<{ uri: string; name: string }> {
	return [{ uri: fileToUri(client.cwd), name: path.basename(client.cwd) || "workspace" }];
}

/**
 * Handle workspace/workspaceFolders requests from the server.
 */
async function handleWorkspaceFoldersRequest(client: LspClient, message: LspJsonRpcRequest): Promise<void> {
	await sendResponse(client, message.id, currentWorkspaceFolders(client), "workspace/workspaceFolders");
}

/**
 * Handle workspace/configuration requests from the server.
 */
async function handleConfigurationRequest(client: LspClient, message: LspJsonRpcRequest): Promise<void> {
	const params = message.params as { items?: Array<{ section?: string }> };
	const items = params?.items ?? [];
	const result = items.map(item => {
		const section = item.section ?? "";
		return client.config.settings?.[section] ?? null;
	});
	await sendResponse(client, message.id, result, "workspace/configuration");
}

/**
 * Handle workspace/applyEdit requests from the server.
 */
async function handleApplyEditRequest(client: LspClient, message: LspJsonRpcRequest): Promise<void> {
	const params = message.params as { edit?: WorkspaceEdit };
	if (!params?.edit) {
		await sendResponse(
			client,
			message.id,
			{ applied: false, failureReason: "No edit provided" },
			"workspace/applyEdit",
		);
		return;
	}

	try {
		await applyWorkspaceEditWithLsp(params.edit, client.cwd);
		await sendResponse(client, message.id, { applied: true }, "workspace/applyEdit");
	} catch (err) {
		await sendResponse(client, message.id, { applied: false, failureReason: String(err) }, "workspace/applyEdit");
	}
}

function workspaceEditChanges(executed: ExecutedWorkspaceChange[]): {
	finalUris: Set<string>;
	deletedRoots: Set<string>;
	watchedFiles: WatchedFileChange[];
} {
	const finalUris = new Set<string>();
	const deletedRoots = new Set<string>();
	const watchedFiles: WatchedFileChange[] = [];
	const watch = (uri: string, type: FileChangeType) => {
		watchedFiles.push({ filePath: uriToFile(uri), type });
	};

	for (const change of executed) {
		if (change.kind === "edit") {
			finalUris.add(change.uri);
			watch(change.uri, FileChangeType.Changed);
		} else if (change.kind === "create") {
			finalUris.add(change.uri);
			watch(change.uri, FileChangeType.Created);
		} else if (change.kind === "rename") {
			deletedRoots.add(change.oldUri);
			finalUris.add(change.newUri);
			watch(change.oldUri, FileChangeType.Deleted);
			watch(change.newUri, FileChangeType.Created);
		} else {
			deletedRoots.add(change.uri);
			watch(change.uri, FileChangeType.Deleted);
		}
	}

	return { finalUris, deletedRoots, watchedFiles };
}

function uriIsWithin(uri: string, root: string): boolean {
	return uri === root || uri.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** Reconcile open overlays and file watchers with the ops a workspace edit actually performed. */
async function reconcileExecutedChanges(
	executed: ExecutedWorkspaceChange[],
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (executed.length === 0) return;
	const { finalUris, deletedRoots, watchedFiles } = workspaceEditChanges(executed);
	const workspace = path.resolve(cwd);
	const activeClients = Array.from(clients.values()).filter(
		client => client.status === "ready" && path.resolve(client.cwd) === workspace,
	);

	for (const activeClient of activeClients) {
		for (const uri of [...activeClient.openFiles.keys()]) {
			let deleted = false;
			for (const root of deletedRoots) {
				if (uriIsWithin(uri, root)) {
					deleted = true;
					break;
				}
			}
			if (!deleted) continue;
			await sendNotification(activeClient, "textDocument/didClose", { textDocument: { uri } }, signal);
			activeClient.openFiles.delete(uri);
			activeClient.diagnostics.delete(uri);
		}
		for (const uri of finalUris) {
			if (!activeClient.openFiles.has(uri)) continue;
			await refreshFile(activeClient, uriToFile(uri), signal);
		}
	}
	await notifyWorkspaceWatchedFiles(cwd, watchedFiles, signal);
}

/**
 * Apply a server-provided workspace edit and reconcile every affected open LSP document.
 * Runtime callers use this wrapper so later semantic requests observe the committed files.
 * Reconciliation is derived from the ops that actually ran — an op skipped via
 * `ignoreIfExists`/`ignoreIfNotExists` neither closes overlays nor notifies watchers, and
 * when the edit fails partway the already-executed prefix is still reconciled before the
 * error propagates so mutated files never keep stale overlays.
 */
export async function applyWorkspaceEditWithLsp(
	edit: WorkspaceEdit,
	cwd: string,
	signal?: AbortSignal,
): Promise<string[]> {
	const executed: ExecutedWorkspaceChange[] = [];
	let applied: string[];
	try {
		({ applied } = await applyWorkspaceEdit(edit, cwd, change => executed.push(change)));
	} catch (err) {
		// Best-effort: overlays for the mutated prefix must not stay stale, but
		// reconciliation problems must not mask the original apply failure.
		try {
			await reconcileExecutedChanges(executed, cwd, signal);
		} catch (reconcileErr) {
			logger.warn("LSP overlay reconciliation after failed workspace edit failed", {
				error: reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr),
			});
		}
		throw err;
	}
	await reconcileExecutedChanges(executed, cwd, signal);
	return applied;
}

interface DynamicCapabilityRegistration {
	id?: unknown;
	method?: unknown;
}

interface DynamicCapabilityParams {
	registrations?: DynamicCapabilityRegistration[];
	unregisterations?: DynamicCapabilityRegistration[];
	unregistrations?: DynamicCapabilityRegistration[];
}

function updateDynamicCapabilities(client: LspClient, message: LspJsonRpcRequest): void {
	const params = message.params as DynamicCapabilityParams;
	if (message.method === "client/registerCapability") {
		if (!Array.isArray(params.registrations)) return;
		let registrations = client.dynamicCapabilityRegistrations;
		if (!registrations) {
			registrations = new Map();
			client.dynamicCapabilityRegistrations = registrations;
		}
		for (const registration of params.registrations) {
			if (typeof registration.id === "string" && typeof registration.method === "string") {
				registrations.set(registration.id, registration.method);
			}
		}
		return;
	}

	const registrations = client.dynamicCapabilityRegistrations;
	if (!registrations) return;
	const unregistrations = params.unregisterations ?? params.unregistrations;
	if (!Array.isArray(unregistrations)) return;
	for (const registration of unregistrations) {
		if (typeof registration.id === "string") {
			registrations.delete(registration.id);
		}
	}
}

/** Whether the server advertised LSP 3.17 document diagnostic pulls statically or through registration. */
export function supportsDocumentDiagnostics(client: LspClient): boolean {
	const staticProvider = client.serverCapabilities?.diagnosticProvider;
	if (staticProvider) return true;

	const registrations = client.dynamicCapabilityRegistrations;
	if (!registrations) return false;
	for (const method of registrations.values()) {
		if (method === "textDocument/diagnostic") return true;
	}
	return false;
}

/**
 * Respond to a server-initiated request.
 */
async function handleServerRequest(client: LspClient, message: LspJsonRpcRequest): Promise<void> {
	if (message.method === "workspace/configuration") {
		await handleConfigurationRequest(client, message);
		return;
	}
	if (message.method === "workspace/workspaceFolders") {
		await handleWorkspaceFoldersRequest(client, message);
		return;
	}
	if (message.method === "workspace/applyEdit") {
		await handleApplyEditRequest(client, message);
		return;
	}
	if (message.method === "window/workDoneProgress/create") {
		// Accept progress token registration from the server.
		await sendResponse(client, message.id, null, message.method);
		return;
	}
	if (message.method === "client/registerCapability" || message.method === "client/unregisterCapability") {
		updateDynamicCapabilities(client, message);
		// Some servers block semantic requests until dynamic registration succeeds.
		await sendResponse(client, message.id, null, message.method);
		return;
	}
	if (message.method === "window/showMessageRequest") {
		// Headless: no UI to surface the prompt. Spec says null = "no action selected".
		await sendResponse(client, message.id, null, message.method);
		return;
	}
	if (message.method === "window/showDocument") {
		// Headless: nothing to display. Spec result is `{ success: boolean }`.
		await sendResponse(client, message.id, { success: false }, message.method);
		return;
	}
	if (message.method === "workspace/diagnostic/refresh") {
		// The one refresh that carries state we cache. An `interFileDependencies`
		// server sends this when a change elsewhere invalidated results it already
		// gave us — the only notice that a version-matched entry has gone bad
		// through a sibling file.
		//
		// Bump the epoch rather than clearing the store: an empty map reads as
		// "clean", which is a worse lie than a stale entry. Cached entries survive
		// as evidence and are re-validated (or replaced) by the next pull.
		client.diagnosticsEpoch += 1;
		await sendResponse(client, message.id, null, message.method);
		return;
	}
	if (
		message.method === "workspace/semanticTokens/refresh" ||
		message.method === "workspace/inlayHint/refresh" ||
		message.method === "workspace/codeLens/refresh" ||
		message.method === "workspace/codeAction/refresh" ||
		message.method === "workspace/inlineValue/refresh" ||
		message.method === "workspace/foldingRange/refresh"
	) {
		// Nothing cached behind these: void acknowledgement per spec; servers that
		// stall waiting for a reply (same failure mode as the dynamic-registration
		// hang in #3029) move on.
		await sendResponse(client, message.id, null, message.method);
		return;
	}
	await sendResponse(client, message.id, null, message.method, {
		code: -32601,
		message: `Method not found: ${message.method}`,
	});
}

/**
 * Send an LSP response to the server.
 */
async function sendResponse(
	client: LspClient,
	id: LspJsonRpcId,
	result: unknown,
	method: string,
	error?: { code: number; message: string; data?: unknown },
): Promise<void> {
	const response: LspJsonRpcResponse = {
		jsonrpc: "2.0",
		id,
		...(error ? { error } : { result }),
	};

	try {
		await queueWriteMessage(client, response);
	} catch (err) {
		logger.error("LSP failed to respond.", { method, error: String(err) });
	}
}

// =============================================================================
// Client Management
// =============================================================================

/** Timeout for warmup initialize requests (5 seconds) */
export const WARMUP_TIMEOUT_MS = 5000;

/** Max time to poll rust-analyzer after progress ends but before Cargo workspaces are ready. */
const RUST_ANALYZER_WORKSPACE_READY_TIMEOUT_MS = 5_000;
const RUST_ANALYZER_WORKSPACE_READY_POLL_MS = 100;
const RUST_ANALYZER_WORKSPACE_READY_SETTLE_MS = 2_000;
const RUST_ANALYZER_STATUS_REQUEST_TIMEOUT_MS = 1_000;
const rustAnalyzerReadyClients = new WeakSet<LspClient>();

function commandBasename(command: string): string {
	const slash = command.lastIndexOf("/");
	const backslash = command.lastIndexOf("\\");
	const separator = Math.max(slash, backslash);
	return separator === -1 ? command : command.slice(separator + 1);
}

/**
 * True when this client speaks the rust-analyzer protocol, detected by the
 * command basename (`rust-analyzer[.exe]`) of the configured or resolved
 * binary. Callers use it to gate rust-analyzer-only requests such as
 * `rust-analyzer/reloadWorkspace` (see {@link reloadServer}).
 */
export function isRustAnalyzerClient(client: LspClient): boolean {
	return (
		commandBasename(client.config.command) === "rust-analyzer" ||
		(client.config.resolvedCommand ? commandBasename(client.config.resolvedCommand) === "rust-analyzer" : false)
	);
}

function isRustAnalyzerStatusTimeout(err: unknown): boolean {
	return err instanceof Error && err.message.startsWith("LSP request rust-analyzer/analyzerStatus timed out after ");
}

async function waitForRustAnalyzerWorkspace(client: LspClient, signal?: AbortSignal): Promise<void> {
	if (rustAnalyzerReadyClients.has(client)) {
		return;
	}
	const timings = client.config.workspaceReadyTimings;
	const timeoutMs = timings?.timeoutMs ?? RUST_ANALYZER_WORKSPACE_READY_TIMEOUT_MS;
	const pollMs = timings?.pollMs ?? RUST_ANALYZER_WORKSPACE_READY_POLL_MS;
	const settleMs = timings?.settleMs ?? RUST_ANALYZER_WORKSPACE_READY_SETTLE_MS;
	const statusRequestTimeoutMs = timings?.statusRequestTimeoutMs ?? RUST_ANALYZER_STATUS_REQUEST_TIMEOUT_MS;
	const started = Date.now();
	const deadline = started + timeoutMs;
	while (true) {
		throwIfAborted(signal);
		let status: unknown;
		try {
			status = await sendRequest(client, "rust-analyzer/analyzerStatus", {}, signal, statusRequestTimeoutMs);
		} catch (err) {
			if (!isRustAnalyzerStatusTimeout(err) || Date.now() >= deadline) {
				return;
			}
			await Bun.sleep(pollMs);
			continue;
		}
		const ready = typeof status === "string" && !status.startsWith("No workspaces");
		if (ready && Date.now() - started >= settleMs) {
			rustAnalyzerReadyClients.add(client);
			return;
		}
		if (Date.now() >= deadline) {
			return;
		}
		await Bun.sleep(pollMs);
	}
}

const PROJECT_LOAD_TIMEOUT_MS = 15_000;

/** Readiness cap for servers that signal readiness via a dedicated
 *  notification (`ServerConfig.readyNotification`) instead of $/progress. */
const READY_NOTIFICATION_TIMEOUT_MS = 30_000;

/** Max time to wait for graceful LSP shutdown and process exit. */
const SHUTDOWN_TIMEOUT_MS = 5_000;
const EXIT_TIMEOUT_MS = 1_000;

function clientKey(config: ServerConfig, cwd: string): string {
	return `${config.command}:${cwd}`;
}

/** Allow an explicit user reload to retry a matching initialization failure immediately. */
export function clearInitializationFailure(config: ServerConfig, cwd: string): void {
	const key = clientKey(config, cwd);
	initFailures.delete(key);
	failedServers.delete(key);
}

/**
 * Get or create an LSP client for the given server configuration and working directory.
 * @param config - Server configuration
 * @param cwd - Working directory
 * @param initTimeoutMs - Optional hard deadline for the initialize handshake (warmup / other
 *   short-lived callers). When set it takes precedence over `signal` inside `sendRequest`.
 * @param signal - Optional caller abort signal. Threaded into the initialize `sendRequest`
 *   and the `initialized` notification so a wedged server surfaces the caller's
 *   timeout/cancel instead of falling back to the internal 30s default.
 */
export async function getOrCreateClient(
	config: ServerConfig,
	cwd: string,
	initTimeoutMs?: number,
	signal?: AbortSignal,
): Promise<LspClient> {
	const key = clientKey(config, cwd);

	// Check if client already exists
	const existingClient = clients.get(key);
	if (existingClient) {
		existingClient.lastActivity = Date.now();
		return existingClient;
	}

	// Check if another coroutine is already creating this client
	const existingLock = clientLocks.get(key);
	if (existingLock) {
		return existingLock;
	}

	// Fail fast on a recent deterministic init failure instead of re-spawning
	// a broken server (and paying its full init wait) on every call.
	const recentFailure = initFailures.get(key);
	if (recentFailure) {
		if (Date.now() - recentFailure.at < INIT_FAILURE_BACKOFF_MS) {
			const message = `LSP server ${config.command} failed to initialize recently: ${recentFailure.message}`;
			failedServers.set(key, {
				name: config.command,
				cwd,
				fileTypes: config.fileTypes,
				detail: message,
			});
			throw new Error(message);
		}
		initFailures.delete(key);
		failedServers.delete(key);
	}

	// Fail fast when a previously-ready server is crash-looping so we stop
	// re-spawning it (and reloading its whole project) on every call. Crashes
	// age out of the rolling window, so the server recovers on its own.
	const crashes = crashHistory.get(key);
	if (crashes) {
		const now = Date.now();
		const inWindow = crashes.filter(t => now - t < CRASH_LOOP_WINDOW_MS);
		if (inWindow.length === 0) {
			crashHistory.delete(key);
		} else {
			if (inWindow.length !== crashes.length) crashHistory.set(key, inWindow);
			if (inWindow.length >= CRASH_LOOP_THRESHOLD) {
				const retrySecs = Math.ceil((CRASH_LOOP_WINDOW_MS - (now - inWindow[0]!)) / 1000);
				const message =
					`LSP server ${config.command} is crash-looping (${inWindow.length} crashes in ` +
					`${Math.round(CRASH_LOOP_WINDOW_MS / 60000)}m); backing off ~${retrySecs}s. ` +
					`See the last exit's stderr in the omp log.`;
				failedServers.set(key, {
					name: config.command,
					cwd,
					fileTypes: config.fileTypes,
					detail: message,
				});
				throw new Error(message);
			}
		}
	}

	startingServers.set(key, {
		name: config.command,
		cwd,
		fileTypes: config.fileTypes,
		detail: null,
	});
	failedServers.delete(key);

	// Create new client with lock
	const clientPromise = (async () => {
		const baseCommand = config.resolvedCommand ?? config.command;
		const baseArgs = config.args ?? [];

		// Wrap with lspmux if available and supported
		const { command, args, env } = isLspmuxSupported(baseCommand)
			? await getLspmuxCommand(baseCommand, baseArgs)
			: { command: baseCommand, args: baseArgs };

		// Some servers write toolchain artifacts into their process CWD (Roslyn
		// LS: MSBuild design-time-build `*.binlog` dirs). Isolate those to a
		// disposable scratch dir so they never land in the user's workspace —
		// the real workspace still reaches the server via `rootUri`/`rootPath`/
		// `workspaceFolders` in the `initialize` request below.
		let scratchCwd: string | undefined;
		if (config.spawnInScratchCwd) {
			scratchCwd = path.join(getLspScratchDir(), `${hashPath(cwd)}-${process.pid}-${scratchCwdSeq++}`);
			await fs.mkdir(scratchCwd, { recursive: true });
		}

		// Prefer the broker-shared server unless an external lspmux wrapper is
		// already multiplexing this command, or the server needs an isolated
		// scratch CWD (the mux daemon spawns servers in the shared project cwd,
		// which would defeat that isolation). Any shared-path failure falls back
		// to a private spawn so LSP never regresses on broker trouble.
		let proc: LspTransport | null = null;
		if (sharedLspEnabled && command === baseCommand && scratchCwd === undefined) {
			proc = await connectSharedLspTransport({ command, args, cwd, env, signal });
		}
		proc ??= ptree.spawn([command, ...args], {
			cwd: scratchCwd ?? cwd,
			stdin: "pipe",
			env: env ? { ...Bun.env, ...env } : undefined,
		});

		let resolveProjectLoaded!: () => void;
		const projectLoaded = new Promise<void>(resolve => {
			resolveProjectLoaded = resolve;
		});
		// Auto-resolve after timeout in case server doesn't use progress tokens
		// (or never sends its configured readiness notification).
		const projectLoadTimeoutMs = config.readyNotification ? READY_NOTIFICATION_TIMEOUT_MS : PROJECT_LOAD_TIMEOUT_MS;
		const projectLoadTimeout = setTimeout(resolveProjectLoaded, projectLoadTimeoutMs);
		const originalResolve = resolveProjectLoaded;
		resolveProjectLoaded = () => {
			clearTimeout(projectLoadTimeout);
			originalResolve();
		};

		const client: LspClient = {
			name: key,
			cwd,
			proc,
			scratchCwd,
			config,
			requestId: 0,
			diagnostics: new EquivalentUriMap(),
			diagnosticsVersion: 0,
			diagnosticsEpoch: 0,
			dynamicCapabilityRegistrations: new Map(),
			hasReceivedPushDiagnostics: false,
			pullResultIds: new Map(),
			openFiles: new Map(),
			pendingRequests: new Map(),
			messageBuffer: new Uint8Array(0),
			isReading: false,
			status: "connecting",
			lastActivity: Date.now(),
			writeQueue: Promise.resolve(),
			activeProgressTokens: new Set(),
			projectLoaded,
			resolveProjectLoaded,
		};

		// Crash recovery — runs whether `proc.exited` resolves cleanly or
		// rejects (kill-with-reason path in ptree, or unexpected Bun rejection).
		// Without dual-handler dispatch a stale client lingers in the registry,
		// `projectLoaded` never settles, and pending requests hang forever —
		// which deadlocks any caller awaiting them and can keep the agent
		// spinning on a tight render loop until the parent process is killed.
		// Guard the registry deletes by identity so a late exit from a replaced
		// client can't evict the fresh one that took over its key.
		const handleClientExit = () => {
			if (clients.get(key) === client) clients.delete(key);
			if (clientLocks.get(key) === clientPromise) clientLocks.delete(key);
			client.resolveProjectLoaded();

			// Surface the crash reason and count it toward crash-loop backoff.
			// ptree keeps the last 32KB of stderr, which includes any .NET
			// "Unhandled exception"/"Stack overflow" banner printed before the
			// runtime aborts — omp otherwise discards it, leaving crashes
			// undiagnosable. Skip both for an intentional shutdown; only count a
			// server that had reached ready (init failures use `initFailures`).
			const rawStderr = proc.peekStderr().trim();
			if (!client.intentionalExit) {
				logger.warn("LSP server exited unexpectedly", {
					server: key,
					exitCode: proc.exitCode,
					stderr: rawStderr || "(no stderr captured)",
				});
				if (client.reachedReady) {
					const now = Date.now();
					const recent = (crashHistory.get(key) ?? []).filter(t => now - t < CRASH_LOOP_WINDOW_MS);
					recent.push(now);
					crashHistory.set(key, recent);
					let detail = rawStderr
						? `LSP server exited unexpectedly: ${rawStderr}`
						: `LSP server exited unexpectedly (code ${proc.exitCode}).`;
					if (recent.length >= CRASH_LOOP_THRESHOLD) {
						const retrySecs = Math.ceil((CRASH_LOOP_WINDOW_MS - (now - recent[0]!)) / 1000);
						detail =
							`LSP server ${client.config.command} is crash-looping (${recent.length} crashes in ` +
							`${Math.round(CRASH_LOOP_WINDOW_MS / 60000)}m); backing off ~${retrySecs}s. ` +
							`See the last exit's stderr in the omp log.`;
					}
					failedServers.set(key, {
						name: client.config.command,
						cwd: client.cwd,
						fileTypes: client.config.fileTypes,
						detail,
					});
				}
			} else {
				failedServers.delete(key);
			}

			// Reject any pending requests — the server is gone, they will never complete.
			if (client.pendingRequests.size > 0) {
				// Strip informational log lines (e.g. marksman's [INF]/[DBG] prefix)
				// — they are startup noise, not actionable errors.
				const stderr = rawStderr
					.split("\n")
					.filter(line => !/^\[\d{2}:\d{2}:\d{2} (?:INF|DBG|VRB)\]/.test(line))
					.join("\n")
					.trim();
				const code = proc.exitCode;
				const err = new Error(
					stderr ? `LSP server exited (code ${code}): ${stderr}` : `LSP server exited unexpectedly (code ${code})`,
				);
				for (const pending of client.pendingRequests.values()) {
					pending.reject(err);
				}
				client.pendingRequests.clear();
			}

			// Remove the isolated scratch working dir (and any artifacts the
			// server dumped into it). Best-effort and idempotent — a crash
			// respawn gets a fresh dir via the monotonic sequence.
			if (client.scratchCwd !== undefined) {
				const dir = client.scratchCwd;
				client.scratchCwd = undefined;
				void fs.rm(dir, { recursive: true, force: true }).catch(() => {});
			}
		};
		proc.exited.then(handleClientExit, handleClientExit);

		// Start background message reader
		startMessageReader(client);

		try {
			// Send initialize request
			const initResult = (await sendRequest(
				client,
				"initialize",
				{
					processId: process.pid,
					rootUri: fileToUri(cwd),
					rootPath: cwd,
					capabilities: CLIENT_CAPABILITIES,
					initializationOptions: config.initOptions ?? {},
					workspaceFolders: currentWorkspaceFolders(client),
				},
				signal,
				initTimeoutMs,
			)) as { capabilities?: unknown };

			if (!initResult) {
				throw new Error("Failed to initialize LSP: no response");
			}

			client.serverCapabilities = initResult.capabilities as LspClient["serverCapabilities"];

			// Finish the initialize handshake before publishing the client as ready.
			await sendNotification(client, "initialized", {}, signal);
			await sendNotification(
				client,
				"workspace/didChangeConfiguration",
				{ settings: config.settings ?? {} },
				signal,
			);

			// Generic post-init bring-up (e.g. Roslyn LS solution/open) — after
			// `initialized`, before the client is published as ready.
			await sendPostInitNotifications(client, signal);

			client.status = "ready";
			client.reachedReady = true;
			// Publish only after init succeeds: pre-init clients are reachable
			// solely through clientLocks, so concurrent callers (warmup vs first
			// tool call) wait for init instead of using an unacknowledged client.
			clients.set(key, client);
			initFailures.delete(key);
			failedServers.delete(key);
			return client;
		} catch (err) {
			// Clean up on initialization failure
			client.status = "error";
			if (clients.get(key) === client) clients.delete(key);
			proc.kill();
			const message = err instanceof Error ? err.message : String(err);
			// Negative-cache deterministic failures. Timeouts under a
			// caller-shortened deadline (warmup/writethrough) and caller-signal
			// aborts are transient — the server may simply be slow or the user may
			// have cancelled, so a later call with a fresh deadline should retry.
			if (!signal?.aborted && !(initTimeoutMs !== undefined && message.includes("timed out"))) {
				initFailures.set(key, { at: Date.now(), message });
			}
			failedServers.set(key, {
				name: config.command,
				cwd,
				fileTypes: config.fileTypes,
				detail: message,
			});
			throw err;
		} finally {
			startingServers.delete(key);
			clientLocks.delete(key);
		}
	})();

	clientLocks.set(key, clientPromise);
	return clientPromise;
}

/** Return an active or already-starting client without starting a language server. */
export async function getActiveOrPendingClient(
	config: ServerConfig,
	cwd: string,
	signal?: AbortSignal,
): Promise<LspClient | undefined> {
	throwIfAborted(signal);
	const client = clients.get(clientKey(config, cwd));
	if (client) {
		client.lastActivity = Date.now();
		return client;
	}

	const pending = clientLocks.get(clientKey(config, cwd));
	if (!pending) return undefined;
	try {
		return await untilAborted(signal, pending);
	} catch {
		throwIfAborted(signal);
		return undefined;
	}
}

// =============================================================================
// Post-init lifecycle (generic server bring-up)
// =============================================================================

// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal — runtime interpolation token, not a template
const SOLUTION_URI_TOKEN = "${SOLUTION_URI}";
// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal — runtime interpolation token, not a template
const PROJECT_URIS_TOKEN = "${PROJECT_URIS}";
const MAX_PROJECT_URIS = 32;

interface WorkspaceTokens {
	solutionUri?: string;
	projectUris: string[];
}

/**
 * Resolve workspace-token values for post-init notification interpolation.
 * `${SOLUTION_URI}` = first `*.sln`/`*.slnx` directly at the workspace root
 * (alphabetical for determinism). `${PROJECT_URIS}` = workspace `*.csproj`
 * URIs, resolved ONLY when no solution exists — fallback semantics, because
 * the consumer contract (Roslyn LS `solution/open` / `project/open`) is
 * one-or-the-other, never both.
 */
async function resolveWorkspaceTokens(cwd: string): Promise<WorkspaceTokens> {
	let entries: string[];
	try {
		entries = await fs.readdir(cwd);
	} catch {
		return { projectUris: [] };
	}
	const solutions = entries.filter(entry => entry.endsWith(".sln") || entry.endsWith(".slnx")).sort();
	if (solutions.length > 0) {
		return { solutionUri: fileToUri(path.join(cwd, solutions[0])), projectUris: [] };
	}
	const projectUris: string[] = [];
	const glob = new Bun.Glob("**/*.csproj");
	for await (const match of glob.scan({ cwd, onlyFiles: true })) {
		const segments = match.split(/[\\/]/);
		if (segments.includes("bin") || segments.includes("obj") || segments.includes("node_modules")) continue;
		projectUris.push(fileToUri(path.join(cwd, match)));
		if (projectUris.length >= MAX_PROJECT_URIS) break;
	}
	projectUris.sort();
	return { projectUris };
}

/**
 * Substitute workspace tokens in a notification params tree. `missing: true`
 * when a referenced token has no value — the caller skips that notification.
 */
function interpolateWorkspaceTokens(value: unknown, tokens: WorkspaceTokens): { value: unknown; missing: boolean } {
	let missing = false;
	const walk = (node: unknown): unknown => {
		if (typeof node === "string") {
			if (node === SOLUTION_URI_TOKEN) {
				if (!tokens.solutionUri) {
					missing = true;
					return node;
				}
				return tokens.solutionUri;
			}
			if (node === PROJECT_URIS_TOKEN) {
				if (tokens.projectUris.length === 0) {
					missing = true;
					return node;
				}
				return tokens.projectUris;
			}
			if (node.includes(SOLUTION_URI_TOKEN)) {
				if (!tokens.solutionUri) {
					missing = true;
					return node;
				}
				return node.replaceAll(SOLUTION_URI_TOKEN, tokens.solutionUri);
			}
			return node;
		}
		if (Array.isArray(node)) return node.map(walk);
		if (node && typeof node === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, entry] of Object.entries(node)) out[key] = walk(entry);
			return out;
		}
		return node;
	};
	const result = walk(value);
	return { value: result, missing };
}

/**
 * Send configured post-init notifications ({@link ServerConfig.postInitNotifications}).
 * Best-effort per notification: unresolvable tokens skip it, send failures
 * degrade to a log — server bring-up must not fail client creation.
 */
async function sendPostInitNotifications(client: LspClient, signal?: AbortSignal): Promise<void> {
	const notifications = client.config.postInitNotifications;
	if (!notifications || notifications.length === 0) return;
	const tokens = await resolveWorkspaceTokens(client.cwd);
	for (const notification of notifications) {
		const { value, missing } = interpolateWorkspaceTokens(notification.params, tokens);
		if (missing) {
			logger.debug("LSP post-init notification skipped: unresolved workspace token", {
				server: client.name,
				method: notification.method,
			});
			continue;
		}
		try {
			await sendNotification(client, notification.method, value, signal);
		} catch (err) {
			logger.warn("LSP post-init notification failed", {
				server: client.name,
				method: notification.method,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

// =============================================================================
// Pull Diagnostics (textDocument/diagnostic, workspace/diagnostic)
// =============================================================================

/** True when the server's diagnostic provider supports workspace-wide pulls. */
export function supportsWorkspacePullDiagnostics(client: LspClient): boolean {
	const provider = client.serverCapabilities?.diagnosticProvider;
	return typeof provider === "object" && provider !== null && provider.workspaceDiagnostics === true;
}

interface DocumentDiagnosticReport {
	kind?: "full" | "unchanged";
	resultId?: string;
	items?: Diagnostic[];
}

interface WorkspaceDiagnosticReportItem extends DocumentDiagnosticReport {
	uri: string;
	version?: number | null;
}

const PULL_DIAGNOSTICS_TIMEOUT_MS = 10_000;
const WORKSPACE_PULL_DIAGNOSTICS_TIMEOUT_MS = 30_000;

/**
 * Pull diagnostics for one document (`textDocument/diagnostic`) and feed the
 * same per-URI store the push path fills, so waiters/ledger/writethrough stay
 * engine-agnostic. Per-server storage is last-writer-replace — push and pull
 * results never merge, so servers advertising both cannot double-count.
 * Returns true when the store now reflects a server-fresh result.
 */
export async function pullDocumentDiagnostics(
	client: LspClient,
	uri: string,
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<boolean> {
	if (!supportsDocumentDiagnostics(client)) return false;
	try {
		const report = (await sendRequest(
			client,
			"textDocument/diagnostic",
			{ textDocument: { uri }, previousResultId: client.pullResultIds.get(uri) },
			signal,
			timeoutMs ?? PULL_DIAGNOSTICS_TIMEOUT_MS,
		)) as DocumentDiagnosticReport | undefined;
		if (!report) return false;
		if (report.resultId) client.pullResultIds.set(uri, report.resultId);
		const documentVersion = client.openFiles.get(uri)?.version ?? null;
		if (report.kind === "unchanged") {
			// Server re-validated against current content: current set is fresh,
			// so it re-enters the current epoch even though the items are reused.
			const stored = client.diagnostics.get(uri);
			if (stored) {
				stored.version = documentVersion;
				stored.epoch = client.diagnosticsEpoch;
			} else {
				client.diagnostics.set(uri, {
					diagnostics: [],
					version: documentVersion,
					epoch: client.diagnosticsEpoch,
				});
			}
			client.diagnosticsVersion += 1;
			return true;
		}
		client.diagnostics.set(uri, {
			diagnostics: report.items ?? [],
			version: documentVersion,
			epoch: client.diagnosticsEpoch,
		});
		client.diagnosticsVersion += 1;
		return true;
	} catch (err) {
		if (signal?.aborted) throw abortReason(signal);
		logger.debug("LSP pull diagnostics failed", {
			server: client.name,
			error: err instanceof Error ? err.message : String(err),
		});
		return false;
	}
}

/**
 * Workspace-wide diagnostics pull (`workspace/diagnostic`). Feeds each
 * per-document report into the same store as push/document-pull. Returns the
 * URIs the server reported on, or null when unsupported/failed (callers fall
 * back to other strategies). v1 awaits the final response and tolerates —
 * but does not stream — $/progress partial results; a server that only
 * delivers partials times out harmlessly into the fallback.
 */
export async function pullWorkspaceDiagnostics(
	client: LspClient,
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<string[] | null> {
	if (!supportsWorkspacePullDiagnostics(client)) return null;
	try {
		const previousResultIds = Array.from(client.pullResultIds, ([uri, value]) => ({ uri, value }));
		const response = (await sendRequest(
			client,
			"workspace/diagnostic",
			{ previousResultIds },
			signal,
			timeoutMs ?? WORKSPACE_PULL_DIAGNOSTICS_TIMEOUT_MS,
		)) as { items?: WorkspaceDiagnosticReportItem[] } | undefined;
		if (!response?.items) return null;
		const touched: string[] = [];
		for (const item of response.items) {
			if (!item?.uri) continue;
			if (item.resultId) client.pullResultIds.set(item.uri, item.resultId);
			if (item.kind === "unchanged") {
				const stored = client.diagnostics.get(item.uri);
				if (stored) {
					// Server-validated as still current: re-enter the live epoch.
					stored.epoch = client.diagnosticsEpoch;
					touched.push(item.uri);
				}
				continue;
			}
			client.diagnostics.set(item.uri, {
				diagnostics: item.items ?? [],
				version: item.version ?? null,
				epoch: client.diagnosticsEpoch,
			});
			touched.push(item.uri);
		}
		client.diagnosticsVersion += 1;
		return touched;
	} catch (err) {
		if (signal?.aborted) throw abortReason(signal);
		logger.debug("LSP workspace pull diagnostics failed", {
			server: client.name,
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}

/** LSP `TextDocumentSyncKind.Incremental`. */
const SYNC_KIND_INCREMENTAL = 2;

/**
 * The server's document-sync mode, read from the `textDocumentSync` capability
 * (number shorthand or options object). Falls back to full-document sync, which
 * is what servers that omit the capability have always been sent.
 */
function documentSyncKind(client: LspClient): TextDocumentSyncKind {
	const sync = client.serverCapabilities?.textDocumentSync;
	if (typeof sync === "number") return sync;
	return sync?.change ?? 1;
}

/** End position of `text` in UTF-16 units — the range end covering all of it. */
function documentEnd(text: string): Position {
	let line = 0;
	let lineStart = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 13 /* CR */) {
			if (text.charCodeAt(i + 1) === 10) i++;
		} else if (code !== 10 /* LF */) {
			continue;
		}
		line++;
		lineStart = i + 1;
	}
	return { line, character: text.length - lineStart };
}

/**
 * `contentChanges` payload replacing an open document's whole text.
 *
 * Servers advertising incremental sync may dereference `range` unconditionally
 * — Roslyn LS throws an unhandled `NullReferenceException` and takes the whole
 * process down on a rangeless entry — so the replacement is expressed as one
 * edit spanning the text the server currently holds. Full-sync servers keep
 * getting the plain `{ text }` form.
 */
function wholeDocumentChange(
	client: LspClient,
	previousEnd: Position | undefined,
	content: string,
): TextDocumentContentChangeEvent[] {
	if (previousEnd === undefined || documentSyncKind(client) !== SYNC_KIND_INCREMENTAL) return [{ text: content }];
	return [{ range: { start: { line: 0, character: 0 }, end: previousEnd }, text: content }];
}

/**
 * Ensure a file is opened in the LSP client.
 * Sends didOpen notification if the file is not already tracked.
 */
export async function ensureFileOpen(client: LspClient, filePath: string, signal?: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	const uri = fileToUri(filePath);
	const lockKey = `${client.name}:${uri}`;

	// Check if file is already open
	if (client.openFiles.has(uri)) {
		return;
	}

	// Check if another operation is already opening this file
	const existingLock = fileOperationLocks.get(lockKey);
	if (existingLock) {
		await untilAborted(signal, () => existingLock);
		return;
	}

	// Lock and open file
	const openPromise = (async () => {
		throwIfAborted(signal);
		// Double-check after acquiring lock
		if (client.openFiles.has(uri)) {
			return;
		}

		let content: string;
		try {
			content = await Bun.file(filePath).text();
			throwIfAborted(signal);
		} catch (err) {
			if (isEnoent(err)) return;
			throw err;
		}
		const languageId = client.config.languageId ?? detectLanguageId(filePath);
		throwIfAborted(signal);

		await sendNotification(
			client,
			"textDocument/didOpen",
			{
				textDocument: {
					uri,
					languageId,
					version: 1,
					text: content,
				},
			},
			signal,
		);

		client.openFiles.set(uri, {
			version: 1,
			languageId,
			contentHash: Bun.hash.wyhash(content),
			end: documentEnd(content),
		});
		client.lastActivity = Date.now();
	})();

	fileOperationLocks.set(lockKey, openPromise);
	try {
		await openPromise;
	} finally {
		fileOperationLocks.delete(lockKey);
	}
}

/**
 * Wait for the server's initial project loading to complete.
 * Races the server's $/progress tracking against the abort signal.
 * Returns immediately if loading already completed or timed out.
 */
export async function waitForProjectLoaded(client: LspClient, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return;
	await Promise.race([
		client.projectLoaded,
		...(signal
			? [new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]
			: []),
	]);
	if (isRustAnalyzerClient(client)) {
		await waitForRustAnalyzerWorkspace(client, signal);
	}
}

/** Bound for waiting out active indexing before answering an explicit
 *  diagnostics request. Correctness over latency (spec: noise-control S3). */
export const DIAGNOSTICS_INDEXING_PATIENCE_MS = 60_000;

const INDEXING_SETTLE_POLL_MS = 250;

/**
 * Wait until no client in `clients` has active $/progress work, bounded by
 * `boundMs`. Returns true when settled, false on bound/abort with work
 * still active. Never spawns servers — callers pass already-live clients.
 */
export async function waitForIndexingSettled(
	clients: readonly LspClient[],
	boundMs: number,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + boundMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) return false;
		if (clients.every(c => c.activeProgressTokens.size === 0)) return true;
		await Bun.sleep(INDEXING_SETTLE_POLL_MS);
	}
	return clients.every(c => c.activeProgressTokens.size === 0);
}

/**
 * Sync in-memory content to the LSP client without reading from disk.
 * Use this to provide instant feedback during edits before the file is saved.
 */
export async function syncContent(
	client: LspClient,
	filePath: string,
	content: string,
	signal?: AbortSignal,
): Promise<void> {
	const uri = fileToUri(filePath);
	const lockKey = `${client.name}:${uri}`;
	throwIfAborted(signal);

	const existingLock = fileOperationLocks.get(lockKey);
	if (existingLock) {
		await untilAborted(signal, () => existingLock);
	}

	const syncPromise = (async () => {
		const contentHash = Bun.hash.wyhash(content);
		const info = client.openFiles.get(uri);

		if (info?.contentHash === contentHash) {
			// Unchanged buffer (e.g. an editor resync after a reconnect): skip
			// the didChange. Servers skip rebuilding identical content and never
			// republish, so clearing `client.diagnostics` here would permanently
			// drop the document's last diagnostics snapshot.
			client.lastActivity = Date.now();
			return;
		}

		// Clear stale diagnostics before syncing new content
		client.diagnostics.delete(uri);

		if (!info) {
			// Open file with provided content instead of reading from disk
			const languageId = client.config.languageId ?? detectLanguageId(filePath);
			throwIfAborted(signal);
			await sendNotification(
				client,
				"textDocument/didOpen",
				{
					textDocument: {
						uri,
						languageId,
						version: 1,
						text: content,
					},
				},
				signal,
			);
			client.openFiles.set(uri, { version: 1, languageId, contentHash, end: documentEnd(content) });
			client.lastActivity = Date.now();
			return;
		}

		const version = ++info.version;
		const contentChanges = wholeDocumentChange(client, info.end, content);
		info.contentHash = contentHash;
		info.end = documentEnd(content);
		throwIfAborted(signal);
		await sendNotification(
			client,
			"textDocument/didChange",
			{
				textDocument: { uri, version },
				contentChanges,
			},
			signal,
		);
		client.lastActivity = Date.now();
	})();

	fileOperationLocks.set(lockKey, syncPromise);
	try {
		await syncPromise;
	} finally {
		fileOperationLocks.delete(lockKey);
	}
}

/**
 * Notify LSP that a file was saved.
 * Assumes content was already synced via syncContent - just sends didSave.
 */
export async function notifySaved(client: LspClient, filePath: string, signal?: AbortSignal): Promise<void> {
	const uri = fileToUri(filePath);
	const info = client.openFiles.get(uri);
	if (!info) return; // File not open, nothing to notify

	throwIfAborted(signal);
	await sendNotification(
		client,
		"textDocument/didSave",
		{
			textDocument: { uri },
		},
		signal,
	);
	client.lastActivity = Date.now();
}

function isPathInsideWorkspace(filePath: string, workspace: string): boolean {
	const relative = path.relative(workspace, path.resolve(filePath));
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Budget for the one-way watched-files notification: a wedged server that
 *  stops draining stdin must never hang the filesystem mutation that
 *  triggered it. Failures degrade to a debug log below. */
const WATCHED_FILES_NOTIFY_TIMEOUT_MS = 2_000;

/**
 * Announce harness-authored filesystem changes to active LSP clients for `cwd`.
 *
 * This covers sibling files that are not open text documents, such as generated
 * CSS modules or type files that another edited document imports immediately.
 *
 * The underlying stdin write drain is self-bounded by
 * {@link WATCHED_FILES_NOTIFY_TIMEOUT_MS}; only an abort of the caller's
 * `signal` rejects.
 */
export async function notifyWorkspaceWatchedFiles(
	cwd: string,
	changes: readonly WatchedFileChange[],
	signal?: AbortSignal,
): Promise<void> {
	throwIfAborted(signal);
	if (changes.length === 0) return;

	const workspace = path.resolve(cwd);
	const activeClients = Array.from(clients.values()).filter(
		client => client.status === "ready" && path.resolve(client.cwd) === workspace,
	);
	if (activeClients.length === 0) return;

	const timeoutSignal = AbortSignal.timeout(WATCHED_FILES_NOTIFY_TIMEOUT_MS);
	const sendSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const results = await Promise.allSettled(
		activeClients.map(async client => {
			const clientChanges = changes
				.filter(change => isPathInsideWorkspace(change.filePath, workspace))
				.map(change => {
					const uri = fileToUri(change.filePath);
					client.diagnostics.delete(uri);
					return { uri, type: change.type };
				});
			if (clientChanges.length === 0) return;
			await sendNotification(client, "workspace/didChangeWatchedFiles", { changes: clientChanges }, sendSignal);
		}),
	);
	throwIfAborted(signal);
	for (const result of results) {
		if (result.status === "rejected") {
			logger.debug("LSP watched-files notification failed", { cwd, error: String(result.reason) });
		}
	}
}

/**
 * Refresh a file in the LSP client.
 * Increments version, sends didChange and didSave notifications.
 */
export async function refreshFile(client: LspClient, filePath: string, signal?: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	const uri = fileToUri(filePath);
	const lockKey = `${client.name}:${uri}`;

	const existingLock = fileOperationLocks.get(lockKey);
	if (existingLock) {
		await untilAborted(signal, () => existingLock);
	}

	const refreshPromise = (async () => {
		throwIfAborted(signal);
		// Drop cached diagnostics for this URI before asking the server to recompute.
		// Otherwise an unrelated publishDiagnostics notification can advance the global
		// diagnostics version and cause waiters to accept stale unversioned diagnostics.
		client.diagnostics.delete(uri);
		const info = client.openFiles.get(uri);

		if (!info) {
			await ensureFileOpen(client, filePath, signal);
			return;
		}

		let content: string;
		try {
			content = await Bun.file(filePath).text();
			throwIfAborted(signal);
		} catch (err) {
			if (isEnoent(err)) return;
			throw err;
		}
		const version = ++info.version;
		const contentChanges = wholeDocumentChange(client, info.end, content);
		info.contentHash = Bun.hash.wyhash(content);
		info.end = documentEnd(content);
		throwIfAborted(signal);

		await sendNotification(
			client,
			"textDocument/didChange",
			{
				textDocument: { uri, version },
				contentChanges,
			},
			signal,
		);
		throwIfAborted(signal);

		await sendNotification(
			client,
			"textDocument/didSave",
			{
				textDocument: { uri },
				text: content,
			},
			signal,
		);

		client.lastActivity = Date.now();
	})();

	fileOperationLocks.set(lockKey, refreshPromise);
	try {
		await refreshPromise;
	} finally {
		fileOperationLocks.delete(lockKey);
	}
}

async function waitForExit(client: LspClient, timeoutMs: number): Promise<boolean> {
	return await Promise.race([
		client.proc.exited.then(
			() => true,
			() => true,
		),
		Bun.sleep(timeoutMs).then(() => false),
	]);
}

/**
 * Tear down a specific client instance using the LSP shutdown/exit handshake.
 *
 * Removes the client from the registry by identity first (never evicting a
 * newer client already republished under the same key), then performs a bounded
 * graceful shutdown, force-killing and awaiting confirmed process exit.
 *
 * @returns `true` once the process is confirmed exited, `false` if it outlived
 * the shutdown budget — callers reporting a restart must treat `false` as a
 * failed teardown, not a completed restart.
 */
export async function shutdownClientInstance(client: LspClient): Promise<boolean> {
	if (clients.get(client.name) === client) clients.delete(client.name);
	failedServers.delete(client.name);

	// Mark before any kill so the exit handler treats this as an intentional
	// shutdown (no crash-loop count, no scary stderr log).
	client.intentionalExit = true;
	const err = new Error("LSP client shutdown");
	for (const pending of Array.from(client.pendingRequests.values())) {
		pending.reject(err);
	}
	client.pendingRequests.clear();

	const shutdownCompleted = await sendRequest(client, "shutdown", null, undefined, SHUTDOWN_TIMEOUT_MS).then(
		() => true,
		() => false,
	);
	if (shutdownCompleted) {
		await sendNotification(client, "exit", undefined).catch(() => {});
		if (await waitForExit(client, EXIT_TIMEOUT_MS)) return true;
	}

	client.proc.kill();
	return await waitForExit(client, EXIT_TIMEOUT_MS);
}

/**
 * Shutdown a specific client by key.
 *
 * @returns `true` when the client is gone (already absent or confirmed exited),
 * `false` if a live process outlived the shutdown budget.
 */
export async function shutdownClient(key: string): Promise<boolean> {
	const client = clients.get(key);
	if (!client) return true;
	return await shutdownClientInstance(client);
}

// =============================================================================
// LSP Protocol Methods
// =============================================================================

/** Default timeout for LSP requests when no abort signal is provided (30 seconds) */
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/**
 * Send an LSP request and wait for response.
 *
 * Timeout policy:
 * - If `timeoutMs` is explicitly provided, that value is used.
 * - Else, if `signal` is provided, no internal timer is installed (the caller
 *   owns the deadline via the signal — typically a wall-clock `AbortSignal.timeout`
 *   from the LSP tool). Installing a second hard-coded 30s timer here used to
 *   cause "timed out after 30000ms" errors even when the caller had requested
 *   `timeout: 60`.
 * - Else (no signal, no explicit timeout), fall back to `DEFAULT_REQUEST_TIMEOUT_MS`
 *   to avoid leaking pending requests forever.
 */
export async function sendRequest(
	client: LspClient,
	method: string,
	params: unknown,
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<unknown> {
	// Atomically increment and capture request ID
	const id = ++client.requestId;
	if (signal?.aborted) {
		const reason = signal.reason instanceof Error ? signal.reason : new ToolAbortError();
		return Promise.reject(reason);
	}

	const request: LspJsonRpcRequest = {
		jsonrpc: "2.0",
		id,
		method,
		params,
	};

	client.lastActivity = Date.now();

	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	let timeout: NodeJS.Timeout | undefined;
	const cleanup = () => {
		if (signal) {
			signal.removeEventListener("abort", abortHandler);
		}
	};
	const abortHandler = () => {
		if (client.pendingRequests.has(id)) {
			client.pendingRequests.delete(id);
		}
		void sendNotification(client, "$/cancelRequest", { id }).catch(() => {});
		if (timeout) clearTimeout(timeout);
		cleanup();
		const reason = signal?.reason instanceof Error ? signal.reason : new ToolAbortError();
		reject(reason);
	};

	const effectiveTimeoutMs = timeoutMs ?? (signal ? undefined : DEFAULT_REQUEST_TIMEOUT_MS);
	if (effectiveTimeoutMs !== undefined) {
		timeout = setTimeout(() => {
			if (client.pendingRequests.has(id)) {
				client.pendingRequests.delete(id);
				void sendNotification(client, "$/cancelRequest", { id }).catch(() => {});
				const err = new Error(`LSP request ${method} timed out after ${effectiveTimeoutMs}ms`);
				cleanup();
				reject(err);
			}
		}, effectiveTimeoutMs);
	}
	if (signal) {
		signal.addEventListener("abort", abortHandler, { once: true });
		if (signal.aborted) {
			abortHandler();
			return promise;
		}
	}

	// Register pending request with timeout wrapper.
	// Settling stamps `lastActivity`: the idle window must be measured from when
	// the exchange finished, not from when it started. Without this a request
	// that outlives the timeout would leave the client instantly reapable the
	// moment it lands, so the next idle sweep would kill a server that had just
	// answered (issue #8390).
	client.pendingRequests.set(id, {
		resolve: result => {
			if (timeout) clearTimeout(timeout);
			client.lastActivity = Date.now();
			cleanup();
			resolve(result);
		},
		reject: err => {
			if (timeout) clearTimeout(timeout);
			client.lastActivity = Date.now();
			cleanup();
			reject(err);
		},
		method,
	});

	// Write request. `queueWriteMessage(..., signal)` bounds the sink flush
	// so a wedged server does not stall the write queue past the signal's
	// deadline; the write-queue teardown kills the client on abort.
	queueWriteMessage(client, request, signal).catch(err => {
		if (timeout) clearTimeout(timeout);
		client.pendingRequests.delete(id);
		cleanup();
		reject(err);
	});
	return promise;
}

/**
 * Send an LSP notification (no response expected).
 * `signal` bounds the underlying `sink.flush()` — without it a server that
 * stops draining stdin blocks every future write on the client's write queue.
 */
export async function sendNotification(
	client: LspClient,
	method: string,
	params: unknown,
	signal?: AbortSignal,
): Promise<void> {
	const notification: LspJsonRpcNotification = {
		jsonrpc: "2.0",
		method,
		params,
	};

	client.lastActivity = Date.now();
	await queueWriteMessage(client, notification, signal);
}

/**
 * Shutdown all LSP clients.
 */
export async function shutdownAll(): Promise<void> {
	stopIdleChecker();
	const clientsToShutdown = Array.from(clients.values());
	clients.clear();
	// Mid-initialize clients live only in clientLocks (publication is deferred
	// until init succeeds) — without this, their server processes outlive
	// shutdown. Failed init promises already cleaned up after themselves.
	const pendingClients = Array.from(clientLocks.values());
	clientLocks.clear();
	startingServers.clear();
	failedServers.clear();
	const seen = new Set<LspClient>(clientsToShutdown);
	await Promise.allSettled([
		...clientsToShutdown.map(client => shutdownClientInstance(client)),
		...pendingClients.map(pending =>
			pending.then(client => {
				if (seen.has(client)) return;
				seen.add(client);
				return shutdownClientInstance(client);
			}),
		),
	]);
}

/** Status of an LSP server. */
export interface LspServerStatus {
	name: string;
	status: "connecting" | "ready" | "error";
	fileTypes: string[];
	cwd: string;
	detail: string | null;
	error?: string;
}

/**
 * Get live and starting LSP clients.
 */
export function getActiveClients(): LspServerStatus[] {
	const statuses: LspServerStatus[] = [];
	for (const [key, client] of clients) {
		statuses.push({
			name: client.config.command,
			status: client.status,
			fileTypes: client.config.fileTypes,
			cwd: client.cwd,
			detail: null,
		});
		if (client.status !== "error") failedServers.delete(key);
	}
	for (const [key, server] of startingServers) {
		if (clients.has(key)) continue;
		statuses.push({ ...server, status: "connecting" });
	}
	return statuses;
}

/** Most recent initialization or crash failure for one configured server. */
export function getLspClientError(config: ServerConfig, cwd: string): string | null {
	const failure = failedServers.get(clientKey(config, cwd));
	return failure?.detail ?? null;
}

/**
 * Return all currently-active LSP clients whose configured file
 * extensions include at least one extension mapping to the requested
 * LSP language id (e.g. `cpp`, `kotlin`, `java`).
 *
 * Used by cross-language protocol pivots (JNI, HIDL, gRPC, AIDL) that
 * need a session for a specific language without spawning one. Returns
 * an empty array when no matching client is active — callers fall back
 * to text-scan paths.
 */
export function getClientByLanguage(lang: string): LspClient[] {
	return selectClientsByLanguages(clients.values(), [lang]);
}

/**
 * Pure selector: filter `clientsIter` to clients whose configured file
 * extensions cover at least one of `langs` (per `detectLanguageId`).
 * Deduped by client identity. Exported for unit tests; production code
 * goes through {@link getClientByLanguage} / {@link getClientByLanguages}.
 */
export function selectClientsByLanguages(clientsIter: Iterable<LspClient>, langs: readonly string[]): LspClient[] {
	if (langs.length === 0) return [];
	const out: LspClient[] = [];
	const seen = new Set<LspClient>();
	for (const client of clientsIter) {
		if (seen.has(client)) continue;
		for (const ext of client.config.fileTypes) {
			// detectLanguageId expects a path; build a synthetic one.
			const id = detectLanguageId(`x${ext}`);
			if (langs.includes(id)) {
				out.push(client);
				seen.add(client);
				break;
			}
		}
	}
	return out;
}

/**
 * Plural form of {@link getClientByLanguage}: fan out across multiple
 * LSP language ids and return the union of matching clients, deduped
 * by client identity. One clangd may serve `cpp` and `c` simultaneously
 * — a single client appears once in the result.
 */
export function getClientByLanguages(langs: readonly string[]): LspClient[] {
	return selectClientsByLanguages(clients.values(), langs);
}

/**
 * Return every currently-active LSP client regardless of language.
 * Used by cross-language actions (inspect and hierarchy queries) that need to fan
 * out a workspace/symbol query to all available servers.
 */
export function getAllLspClients(): LspClient[] {
	return Array.from(clients.values());
}

// =============================================================================
// Process Cleanup
// =============================================================================

// Route signal-triggered LSP cleanup through the shared `postmortem` cleanup
// list so it runs alongside every other session teardown (draft save,
// `session.dispose()`, kernels, MCP) instead of racing them via a
// module-owned `SIGINT`/`SIGTERM` handler + `process.exit(0)`. Historically
// this file registered its own signal handlers that called `shutdownAll()`
// then `process.exit(0)` — winning the race would drop `session_shutdown`
// extensions, orphan background bash/task jobs, and skip the editor draft
// save (issue #4080). `beforeExit` stays as-is: it fires only when the event
// loop drains with no more work, distinct from signal delivery.
if (typeof process !== "undefined") {
	process.on("beforeExit", () => {
		void Promise.allSettled([shutdownAll(), shutdownAllWatchers()]);
	});
	postmortem.register("lsp-shutdown", async () => {
		await Promise.allSettled([shutdownAll(), shutdownAllWatchers()]);
	});
}
