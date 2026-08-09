import * as fs from "node:fs";
import { isEnoent, logger, once, untilAborted } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";
import { isPermissionDeniedError, writeFileWithFallback } from "../tools/file-write-fallback";
import { formatPathRelativeToCwd } from "../tools/path-utils";
import { findChangedSymbols, formatChangedSymbolsSummary } from "./changed-symbols";
import { ensureFileOpen, FileChangeType, getOrCreateClient, notifyWorkspaceWatchedFiles } from "./client";
import { getServersForFile } from "./config";
import {
	captureDiagnosticVersions,
	captureOpenFileVersions,
	capturePreEditDiagnostics,
	DEFERRED_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	type FileDiagnosticsResult,
	FileFormatResult,
	formatContent,
	getDiagnosticsForFile,
	type ImporterDiagnostics,
	INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	limitDiagnosticMessages,
	type ServerVersionMap,
	SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
} from "./diagnostics";
import { findTsJsImporters } from "./importer-scan";
import type { PreEditBaseline } from "./new-only-filter";
import { invalidateForFile } from "./protocol/indexer-cache";
import { getConfig, notifyFileSaved, splitServers, syncFileContent } from "./servers";
import type { ServerConfig } from "./types";
import { summarizeDiagnosticMessages } from "./utils";

/** Options for creating the LSP writethrough callback */
export interface WritethroughOptions {
	/** Whether to format the file using LSP after writing */
	enableFormat?: boolean;
	/** Whether to get LSP diagnostics after writing */
	enableDiagnostics?: boolean;
	/**
	 * Maximum time the writethrough waits for fresh diagnostics before
	 * timing out and returning `undefined`. Default
	 * {@link DEFAULT_WRITETHROUGH_TIMEOUT_MS}. Override at session level via
	 * `lsp.writethroughTimeoutMs` or per-process via
	 * `OMP_LSP_WRITETHROUGH_TIMEOUT_MS`.
	 */
	timeoutMs?: number;
	/** Called when diagnostics arrive after the main timeout. */
	onDeferredDiagnostics?: (diagnostics: FileDiagnosticsResult) => void;
	/** Signal to cancel a pending deferred diagnostics fetch. */
	deferredSignal?: AbortSignal;
	/** Transform diagnostics before surfacing them after a successful fetch. */
	transformDiagnostics?: (absPath: string, result: FileDiagnosticsResult) => FileDiagnosticsResult;
}

/**
 * Default writethrough timeout. Sized for moderate-to-large monorepos —
 * tsserver re-analysis after a save commonly takes 10-25s in workspaces
 * with cross-package imports. Tighten via the `lsp.writethroughTimeoutMs`
 * setting or `OMP_LSP_WRITETHROUGH_TIMEOUT_MS` env var when interactive
 * latency matters more than completeness.
 */
export const DEFAULT_WRITETHROUGH_TIMEOUT_MS = 30_000;

/**
 * Resolve the effective writethrough timeout. Precedence (highest first):
 *   1. `OMP_LSP_WRITETHROUGH_TIMEOUT_MS` environment variable
 *   2. `optionsTimeoutMs` (typically threaded from `lsp.writethroughTimeoutMs` setting)
 *   3. {@link DEFAULT_WRITETHROUGH_TIMEOUT_MS}
 *
 * Non-positive or non-finite values fall through to the next layer.
 */
export function resolveWritethroughTimeoutMs(optionsTimeoutMs: number | undefined): number {
	const envRaw = process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS;
	if (envRaw !== undefined && envRaw.length > 0) {
		const parsed = Number.parseInt(envRaw, 10);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	if (optionsTimeoutMs !== undefined && Number.isFinite(optionsTimeoutMs) && optionsTimeoutMs > 0) {
		return optionsTimeoutMs;
	}
	return DEFAULT_WRITETHROUGH_TIMEOUT_MS;
}

/** Internal resolved form of {@link WritethroughOptions} that the writethrough machinery operates on. */
type ResolvedWritethroughOptions = {
	enableFormat: boolean;
	enableDiagnostics: boolean;
	timeoutMs: number;
	transformDiagnostics?: (absPath: string, result: FileDiagnosticsResult) => FileDiagnosticsResult;
};

/**
 * Re-fetch the current diagnostic set for a previously deferred result.
 * Captures the original fetch's servers and NEW-only baseline, but no version
 * gates — it reports the currently settled truth, which is the point: a
 * cross-file edit may have resolved diagnostics the frozen snapshot still
 * shows. Resolves undefined on failure/cancellation.
 */
export type DeferredDiagnosticsRecheck = (signal?: AbortSignal) => Promise<FileDiagnosticsResult | undefined>;

/** Per-file deferred LSP diagnostics wiring for {@link WritethroughCallback}. */
export type WritethroughDeferredHandle = {
	onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult, recheck: DeferredDiagnosticsRecheck) => void;
	signal: AbortSignal;
	finalize: (diagnostics: FileDiagnosticsResult | undefined) => void;
};

/** Callback type for the LSP writethrough */
export type WritethroughCallback = (
	dst: string,
	content: string,
	signal?: AbortSignal,
	file?: BunFile,
	batch?: LspWritethroughBatchRequest,
	getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
) => Promise<FileDiagnosticsResult | undefined>;

/** No-op writethrough callback */
export async function writethroughNoop(
	dst: string,
	content: string,
	_signal?: AbortSignal,
	file?: BunFile,
	_batch?: LspWritethroughBatchRequest,
	_getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
): Promise<FileDiagnosticsResult | undefined> {
	await writeFileWithFallback(dst, content, file);
	return undefined;
}

interface PendingWritethrough {
	dst: string;
	file?: BunFile;
	changeType: FileChangeType;
	/**
	 * The bytes this entry committed. The flush prefers a fresh read of `dst` so
	 * post-processing sees whatever else in the batch touched the file, and falls
	 * back to these when that read is denied.
	 */
	content: string;
}

interface RunLspWritethroughOptions {
	contentAlreadyWritten?: boolean;
}

interface LspWritethroughBatchRequest {
	id: string;
	flush: boolean;
}

interface LspWritethroughBatchState {
	entries: Map<string, PendingWritethrough>;
	options: ResolvedWritethroughOptions;
}

const writethroughBatches = new Map<string, LspWritethroughBatchState>();

function getOrCreateWritethroughBatch(id: string, options: ResolvedWritethroughOptions): LspWritethroughBatchState {
	const existing = writethroughBatches.get(id);
	if (existing) {
		existing.options.enableFormat ||= options.enableFormat;
		existing.options.enableDiagnostics ||= options.enableDiagnostics;
		existing.options.timeoutMs = Math.max(existing.options.timeoutMs, options.timeoutMs);
		existing.options.transformDiagnostics ??= options.transformDiagnostics;
		return existing;
	}
	const batch: LspWritethroughBatchState = {
		entries: new Map<string, PendingWritethrough>(),
		options: { ...options },
	};
	writethroughBatches.set(id, batch);
	return batch;
}

export async function flushLspWritethroughBatch(
	id: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<FileDiagnosticsResult | undefined> {
	const state = writethroughBatches.get(id);
	if (!state) {
		return undefined;
	}
	writethroughBatches.delete(id);
	return flushWritethroughBatch(Array.from(state.entries.values()), cwd, state.options, signal);
}

function mergeDiagnostics(
	results: Array<FileDiagnosticsResult | undefined>,
	options: ResolvedWritethroughOptions,
): FileDiagnosticsResult | undefined {
	const messages: string[] = [];
	const servers = new Set<string>();
	const indexing = new Set<string>();
	let hasResults = false;
	let hasFormatter = false;
	let formatted = false;

	for (const result of results) {
		if (!result) continue;
		hasResults = true;
		if (result.server) {
			for (const server of result.server.split(",")) {
				const trimmed = server.trim();
				if (trimmed) {
					servers.add(trimmed);
				}
			}
		}
		if (result.messages.length > 0) {
			messages.push(...result.messages);
		}
		for (const name of result.indexing ?? []) {
			indexing.add(name);
		}
		if (result.formatter !== undefined) {
			hasFormatter = true;
			if (result.formatter === FileFormatResult.FORMATTED) {
				formatted = true;
			}
		}
	}

	if (!hasResults && !hasFormatter) {
		return undefined;
	}

	let summary = options.enableDiagnostics ? "no issues" : "OK";
	let errored = false;
	let limitedMessages = messages;
	if (messages.length > 0) {
		const summaryInfo = summarizeDiagnosticMessages(messages);
		summary = summaryInfo.summary;
		errored = summaryInfo.errored;
		limitedMessages = limitDiagnosticMessages(messages);
	}
	const formatter = hasFormatter ? (formatted ? FileFormatResult.FORMATTED : FileFormatResult.UNCHANGED) : undefined;

	return {
		server: servers.size > 0 ? Array.from(servers).join(", ") : undefined,
		messages: limitedMessages,
		summary,
		errored,
		formatter,
		indexing: indexing.size > 0 ? Array.from(indexing) : undefined,
	};
}

/**
 * Build the {@link DeferredDiagnosticsRecheck} closure handed to the deferred
 * sink alongside a late result. Reuses the original fetch's server set and
 * NEW-only baseline, but drops the version gates: the recheck wants the
 * currently settled truth (waitForDiagnostics settle window / pull fallback),
 * not proof of a fresher publish than the original edit.
 */
function makeDiagnosticsRecheck(
	dst: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	preEditBaseline: PreEditBaseline | undefined,
): DeferredDiagnosticsRecheck {
	return async signal => {
		try {
			const timeout = AbortSignal.timeout(10_000);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
			return await getDiagnosticsForFile(dst, cwd, servers, {
				signal: combined,
				preEditBaseline,
				timeoutMs: SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
			});
		} catch {
			// Cancelled or LSP gave up; the caller treats undefined as "no update".
			return undefined;
		}
	};
}

async function scheduleDeferredDiagnosticsFetch(args: {
	dst: string;
	cwd: string;
	servers: Array<[string, ServerConfig]>;
	minVersions: ServerVersionMap | undefined;
	expectedDocumentVersions: ServerVersionMap | undefined;
	preEditBaseline?: PreEditBaseline;
	signal: AbortSignal;
	callback: (diagnostics: FileDiagnosticsResult, recheck: DeferredDiagnosticsRecheck) => void;
}): Promise<void> {
	try {
		const deferredTimeout = AbortSignal.timeout(25_000);
		const combined = AbortSignal.any([args.signal, deferredTimeout]);
		const diagnostics = await getDiagnosticsForFile(args.dst, args.cwd, args.servers, {
			signal: combined,
			minVersions: args.minVersions,
			expectedDocumentVersions: args.expectedDocumentVersions,
			preEditBaseline: args.preEditBaseline,
			timeoutMs: DEFERRED_DIAGNOSTICS_WAIT_TIMEOUT_MS,
		});
		if (args.signal.aborted || diagnostics === undefined) return;
		args.callback(diagnostics, makeDiagnosticsRecheck(args.dst, args.cwd, args.servers, args.preEditBaseline));
	} catch {
		// Cancelled or LSP gave up; silently discard.
	}
}

/**
 * Find files that import `editedFile` (TS/JS) and fetch their post-edit
 * diagnostics in parallel. Each importer is opened in its LSP server so
 * the server publishes its current diagnostic set; results are formatted
 * and returned as ImporterDiagnostics entries.
 *
 * v1 limitation (acknowledged in FileDiagnosticsResult.importers JSDoc):
 * importer diagnostics are NOT NEW-only filtered. The full current set
 * surfaces. Adding a NEW filter for importers requires capturing their
 * baselines pre-sync (see {@link capturePreEditDiagnostics}) which in turn
 * requires discovering importers pre-sync — an expensive workspace scan
 * we'd add only after the importer-noise tradeoff is observed in practice.
 *
 * Cap: max 10 importers (override via OMP_LSP_IMPORTER_FANOUT_MAX). For
 * non-TS/JS targets, findTsJsImporters returns [] immediately.
 */
async function runImporterFanout(
	editedFile: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<ImporterDiagnostics[]> {
	const maxRaw = process.env.OMP_LSP_IMPORTER_FANOUT_MAX;
	const max = maxRaw ? Number.parseInt(maxRaw, 10) : 10;
	const maxImporters = Number.isFinite(max) && max > 0 ? max : 10;

	let importers: string[];
	try {
		importers = await findTsJsImporters(editedFile, cwd, { maxImporters, signal });
	} catch {
		return [];
	}
	if (importers.length === 0) return [];

	const config = getConfig(cwd);
	const settled = await Promise.allSettled(
		importers.map(async (importerPath): Promise<ImporterDiagnostics | null> => {
			const importerServers = getServersForFile(config, importerPath);
			if (importerServers.length === 0) return null;

			// Ensure the importer is opened in any LSP server that handles its
			// extension so the server analyzes it and publishes diagnostics.
			await Promise.allSettled(
				importerServers.map(async ([, serverConfig]) => {
					if (serverConfig.createClient) return;
					const client = await getOrCreateClient(serverConfig, cwd);
					await ensureFileOpen(client, importerPath, signal);
				}),
			);

			const diags = await getDiagnosticsForFile(importerPath, cwd, importerServers, { signal });
			if (!diags || diags.messages.length === 0) return null;
			return {
				file: formatPathRelativeToCwd(importerPath, cwd),
				messages: diags.messages,
				errored: diags.errored,
			};
		}),
	);

	const collected: ImporterDiagnostics[] = [];
	for (const r of settled) {
		if (r.status === "fulfilled" && r.value !== null) collected.push(r.value);
	}
	return collected;
}

/**
 * Fetch post-write diagnostics without making the edit/write block on a slow
 * language server.
 *
 * Blocks inline only briefly ({@link INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS}) for a
 * fresh result. Freshness is enforced by the pre-edit `minVersions` baseline:
 * exact document-version matches return immediately, and unversioned/mismatched
 * publishes must settle with no newer publish before inline acceptance. If
 * nothing fresh arrives in the inline window and a deferred
 * channel is available, the in-flight fetch is handed off to deliver late via
 * `onDeferredDiagnostics`, and this returns `undefined` so the tool result
 * lands immediately. Without a deferred channel (direct/CI callers) it blocks
 * for the standard budget so the result is still returned inline.
 */
async function fetchDiagnosticsWithDeferral(args: {
	dst: string;
	cwd: string;
	servers: Array<[string, ServerConfig]>;
	minVersions: ServerVersionMap | undefined;
	expectedDocumentVersions: ServerVersionMap | undefined;
	preEditBaseline?: PreEditBaseline;
	transformDiagnostics?: ResolvedWritethroughOptions["transformDiagnostics"];
	deferred?: {
		onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult, recheck: DeferredDiagnosticsRecheck) => void;
		signal: AbortSignal;
	};
	signal?: AbortSignal;
}): Promise<FileDiagnosticsResult | undefined> {
	const {
		dst,
		cwd,
		servers,
		minVersions,
		expectedDocumentVersions,
		preEditBaseline,
		transformDiagnostics,
		deferred,
		signal,
	} = args;
	const apply = (d: FileDiagnosticsResult | undefined) =>
		d && transformDiagnostics ? transformDiagnostics(dst, d) : d;

	if (!deferred) {
		// No late-injection channel: block for the standard budget and return inline.
		return apply(
			await getDiagnosticsForFile(dst, cwd, servers, {
				signal,
				minVersions,
				expectedDocumentVersions,
				preEditBaseline,
			}),
		);
	}

	// One background fetch with a generous inner budget; await it only briefly inline.
	const fetchPromise = getDiagnosticsForFile(dst, cwd, servers, {
		signal: deferred.signal,
		minVersions,
		expectedDocumentVersions,
		preEditBaseline,
		timeoutMs: DEFERRED_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	});
	const INLINE_TIMEOUT = Symbol("inline-diagnostics-timeout");
	const raced = await Promise.race([
		fetchPromise,
		Bun.sleep(INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS).then(() => INLINE_TIMEOUT),
	]);
	if (raced !== INLINE_TIMEOUT) {
		return apply(raced as FileDiagnosticsResult | undefined);
	}
	// Slow server: deliver late via the deferred channel; nothing inline. The
	// deferred sink (edit tool) applies its own dedup, so pass the raw result.
	const recheck = makeDiagnosticsRecheck(dst, cwd, servers, preEditBaseline);
	void fetchPromise
		.then(diagnostics => {
			if (diagnostics && !deferred.signal.aborted) deferred.onDeferredDiagnostics(diagnostics, recheck);
		})
		.catch(() => {});
	return undefined;
}

async function runLspWritethrough(
	dst: string,
	content: string,
	cwd: string,
	options: ResolvedWritethroughOptions,
	changeType: FileChangeType,
	signal?: AbortSignal,
	file?: BunFile,
	deferred?: {
		onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult, recheck: DeferredDiagnosticsRecheck) => void;
		signal: AbortSignal;
	},
	runOptions?: RunLspWritethroughOptions,
): Promise<FileDiagnosticsResult | undefined> {
	// Invalidate any cached protocol-pivot entries that watch this
	// file's extension. Cheap; runs before the no-servers early-return
	// so it fires even for languages without an LSP configured.
	invalidateForFile(cwd, dst);
	const { enableFormat, enableDiagnostics, timeoutMs } = options;
	const startMs = performance.now();
	const contentAlreadyWritten = runOptions?.contentAlreadyWritten ?? false;

	let finalContent = content;
	const writeContent = async (value: string) => writeFileWithFallback(dst, value, file);
	const getWritePromise = once(() =>
		contentAlreadyWritten && finalContent === content ? Promise.resolve() : writeContent(finalContent),
	);
	let writeNotified = false;
	const notifyWriteCommitted = async (notifySignal: AbortSignal | undefined = signal) => {
		if (writeNotified) return;
		writeNotified = true;
		try {
			await notifyWorkspaceWatchedFiles(cwd, [{ filePath: dst, type: changeType }], notifySignal);
		} catch (error) {
			if (notifySignal?.aborted && !signal?.aborted) {
				// The operation budget died mid-notify while the caller is still
				// live: allow the post-write retry below to re-announce with the
				// caller's signal (didChangeWatchedFiles is idempotent).
				writeNotified = false;
				return;
			}
			throw error;
		}
	};
	if (!enableFormat && !enableDiagnostics) {
		await getWritePromise();
		await notifyWriteCommitted();
		return undefined;
	}

	const config = getConfig(cwd);
	const servers = getServersForFile(config, dst);

	if (servers.length === 0) {
		await getWritePromise();
		await notifyWriteCommitted();
		return undefined;
	}
	const { lspServers, customLinterServers } = splitServers(servers);
	const useCustomFormatter = enableFormat && customLinterServers.length > 0;

	// Capture diagnostic versions BEFORE syncing to detect stale diagnostics.
	// Bound client creation by the writethrough budget: a hung/broken server
	// must not add its full init wait (30s default) to every edit.
	const minVersionsPromise = enableDiagnostics ? captureDiagnosticVersions(cwd, servers, 5_000, signal) : undefined;
	// Capture pre-edit diagnostic content alongside so the post-edit set can
	// be filtered to only NEW entries.
	const preEditBaselinePromise = enableDiagnostics ? capturePreEditDiagnostics(dst, cwd, servers) : undefined;
	// Both captures cold-start the LSP client. On the custom-formatter path defer
	// them (like minVersions) so client init overlaps formatting instead of
	// blocking it — awaiting here would reintroduce the cold-start latency the
	// deferral exists to avoid, and deadlocks when the formatter is what drives
	// the client to become ready. They resolve inside the formatter Promise.all.
	let minVersions = useCustomFormatter ? undefined : await minVersionsPromise;
	let preEditBaseline = useCustomFormatter ? undefined : await preEditBaselinePromise;
	let expectedDocumentVersions: ServerVersionMap | undefined;

	let formatter: FileFormatResult | undefined;
	let diagnostics: FileDiagnosticsResult | undefined;
	let timedOut = false;
	let synced = false;
	let operationSignal: AbortSignal | undefined;
	try {
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		timeoutSignal.addEventListener(
			"abort",
			() => {
				timedOut = true;
			},
			{ once: true },
		);
		operationSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		await untilAborted(operationSignal, async () => {
			if (useCustomFormatter) {
				// Custom linters operate on on-disk input; the shared pre-write also
				// supports implementations that inspect the file before formatting.
				if (!contentAlreadyWritten) await writeContent(content);
				const [formattedContent, capturedVersions, capturedBaseline] = await Promise.all([
					formatContent(dst, content, cwd, customLinterServers, operationSignal),
					minVersionsPromise,
					preEditBaselinePromise,
				]);
				finalContent = formattedContent;
				minVersions = capturedVersions;
				preEditBaseline = capturedBaseline;
				formatter = finalContent !== content ? FileFormatResult.FORMATTED : FileFormatResult.UNCHANGED;
				if (!contentAlreadyWritten || finalContent !== content) await writeContent(finalContent);
				await notifyWriteCommitted(operationSignal);
				await syncFileContent(dst, finalContent, cwd, lspServers, operationSignal, enableDiagnostics);
			} else {
				// 1. Sync original content to LSP servers
				await syncFileContent(dst, content, cwd, lspServers, operationSignal);

				// 2. Format in-memory via LSP
				if (enableFormat) {
					finalContent = await formatContent(dst, content, cwd, lspServers, operationSignal);
					formatter = finalContent !== content ? FileFormatResult.FORMATTED : FileFormatResult.UNCHANGED;
				}

				// 3. If formatted, sync formatted content to LSP servers
				if (finalContent !== content) {
					await syncFileContent(dst, finalContent, cwd, lspServers, operationSignal);
				}

				// 4. Write to disk
				await getWritePromise();
				await notifyWriteCommitted(operationSignal);
			}

			if (enableDiagnostics) {
				expectedDocumentVersions = await captureOpenFileVersions(dst, cwd, lspServers, operationSignal);
			}

			// 5. Notify saved to LSP servers
			await notifyFileSaved(dst, cwd, lspServers, operationSignal, !useCustomFormatter || enableDiagnostics);
		});
		synced = true;
	} catch {
		if (timedOut) {
			formatter = undefined;
			diagnostics = undefined;
			// Schedule background diagnostic fetch if caller wants deferred results
			if (deferred && !deferred.signal.aborted && enableDiagnostics) {
				void scheduleDeferredDiagnosticsFetch({
					dst,
					cwd,
					servers,
					minVersions,
					expectedDocumentVersions,
					preEditBaseline,
					signal: deferred.signal,
					callback: deferred.onDeferredDiagnostics,
				});
			}
		}
		await getWritePromise();
		// The write above committed even though the operation budget elapsed:
		// announce it on the caller's signal — the dead `operationSignal` would
		// abort the notify before it ever reaches the server.
		await notifyWriteCommitted();
	}

	if (synced && enableDiagnostics) {
		diagnostics = await fetchDiagnosticsWithDeferral({
			dst,
			cwd,
			servers,
			minVersions,
			expectedDocumentVersions,
			preEditBaseline,
			transformDiagnostics: options.transformDiagnostics,
			deferred,
			signal,
		});
	}

	if (formatter !== undefined) {
		diagnostics ??= {
			server: servers.map(([name]) => name).join(", "),
			messages: [],
			summary: "OK",
			errored: false,
		};
		diagnostics.formatter = formatter;
	}

	// Importer fan-out — surface diagnostics for files that import the edited
	// file. Best-effort: if the scan or any per-importer fetch fails, swallow
	// and return primary diagnostics. Disable via OMP_LSP_IMPORTER_FANOUT=false.
	if (enableDiagnostics && diagnostics && process.env.OMP_LSP_IMPORTER_FANOUT !== "false") {
		const importerResults = await runImporterFanout(dst, cwd, signal);
		if (importerResults.length > 0) {
			diagnostics.importers = importerResults;
		}
	}

	// Opt-in: append a one-line `changed_symbols` summary alongside the
	// diagnostic block. Default behaviour unchanged. Best-effort — any
	// failure is swallowed (the writethrough must not break edits).
	if (
		diagnostics &&
		(Bun.env.OMP_LSP_CHANGED_SYMBOLS_WRITETHROUGH === "true" ||
			process.env.OMP_LSP_CHANGED_SYMBOLS_WRITETHROUGH === "true")
	) {
		try {
			const changed = await findChangedSymbols(cwd, {});
			diagnostics.messages = [...diagnostics.messages, formatChangedSymbolsSummary(changed)];
		} catch {
			// swallow
		}
	}

	logger.debug("lsp writethrough complete", {
		dst: formatPathRelativeToCwd(dst, cwd),
		durationMs: Math.round(performance.now() - startMs),
		timeoutMs,
		timedOut,
		hasDiagnostics: diagnostics !== undefined,
		messageCount: diagnostics?.messages?.length ?? 0,
		importerCount: diagnostics?.importers?.length ?? 0,
		serverCount: servers.length,
	});

	return diagnostics;
}

async function flushWritethroughBatch(
	batch: PendingWritethrough[],
	cwd: string,
	options: ResolvedWritethroughOptions,
	signal?: AbortSignal,
	getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
): Promise<FileDiagnosticsResult | undefined> {
	if (batch.length === 0) {
		return undefined;
	}
	const results: Array<FileDiagnosticsResult | undefined> = [];
	for (const entry of batch) {
		const bundle = getDeferred?.(entry.dst);
		let content: string;
		try {
			content = await fs.promises.readFile(entry.dst, "utf8");
		} catch (error) {
			if (isEnoent(error)) {
				bundle?.finalize(undefined);
				continue;
			}
			// A brokered write lands bytes this process may not be able to read
			// back: a sandbox that denies the write commonly denies the read too.
			// Failing here would fail a flush whose every write succeeded, so the
			// content this entry committed stands in for the unreadable file.
			if (!isPermissionDeniedError(error)) throw error;
			content = entry.content;
		}
		const deferredInner =
			bundle &&
			({
				onDeferredDiagnostics: bundle.onDeferredDiagnostics,
				signal: bundle.signal,
			} as const);
		const diag = await runLspWritethrough(
			entry.dst,
			content,
			cwd,
			options,
			entry.changeType,
			signal,
			entry.file,
			deferredInner,
			{ contentAlreadyWritten: true },
		);
		bundle?.finalize(diag);
		results.push(diag);
	}
	return mergeDiagnostics(results, options);
}

/** Create a writethrough callback for LSP aware write operations */
export function createLspWritethrough(cwd: string, options?: WritethroughOptions): WritethroughCallback {
	const resolvedOptions: ResolvedWritethroughOptions = {
		enableFormat: options?.enableFormat ?? false,
		enableDiagnostics: options?.enableDiagnostics ?? false,
		timeoutMs: resolveWritethroughTimeoutMs(options?.timeoutMs),
		transformDiagnostics: options?.transformDiagnostics,
	};
	return async (
		dst: string,
		content: string,
		signal?: AbortSignal,
		file?: BunFile,
		batch?: LspWritethroughBatchRequest,
		getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
	) => {
		const changeType = (await Bun.file(dst).exists()) ? FileChangeType.Changed : FileChangeType.Created;
		if (!batch) {
			const bundle = getDeferred?.(dst);
			const deferredInner =
				bundle &&
				({
					onDeferredDiagnostics: bundle.onDeferredDiagnostics,
					signal: bundle.signal,
				} as const);
			const diagnostics = await runLspWritethrough(
				dst,
				content,
				cwd,
				resolvedOptions,
				changeType,
				signal,
				file,
				deferredInner,
			);
			bundle?.finalize(diagnostics);
			return diagnostics;
		}

		// File commits are never deferred: the batch owns only LSP post-processing,
		// so a later flush cannot replay an obsolete whole-file snapshot.
		try {
			await writethroughNoop(dst, content, signal, file);
		} catch (error) {
			if (batch.flush) {
				const pending = writethroughBatches.get(batch.id);
				if (pending) {
					writethroughBatches.delete(batch.id);
					try {
						await flushWritethroughBatch(
							Array.from(pending.entries.values()),
							cwd,
							pending.options,
							signal,
							getDeferred,
						);
					} catch (flushError) {
						logger.warn("Failed to flush pending LSP batch after final write failure", {
							batchId: batch.id,
							error: flushError instanceof Error ? flushError.message : String(flushError),
						});
					}
				}
			}
			throw error;
		}

		const state = getOrCreateWritethroughBatch(batch.id, resolvedOptions);
		state.entries.set(dst, { dst, file, changeType, content });
		if (!batch.flush) return undefined;

		writethroughBatches.delete(batch.id);
		return flushWritethroughBatch(Array.from(state.entries.values()), cwd, state.options, signal, getDeferred);
	};
}
