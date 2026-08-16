import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { throwIfAborted } from "../tools/tool-errors";
import {
	getActiveClients,
	getActiveOrPendingClient,
	getOrCreateClient,
	isRustAnalyzerClient,
	type LspServerStatus,
	notifySaved,
	sendNotification,
	sendRequest,
	setIdleTimeout,
	shutdownClientInstance,
	syncContent,
	WARMUP_TIMEOUT_MS,
} from "./client";
import { getServersForFile, type LspConfig, loadConfig } from "./config";
import { MUX_RESTART_METHOD } from "./mux/protocol";
import type { LspClient, ServerConfig } from "./types";

/**
 * LSP actions that do not mutate the workspace or language-server state.
 *
 * Membership is the allowlist for `session.lspReadOnly` sessions and picks the
 * "read" approval tier; anything absent is treated as write-tier and hard-blocked
 * under `lspReadOnly`. Unknown/new actions therefore fail closed — add them here
 * when they are pure reads. The only intentional exclusions are `rename`,
 * `rename_file`, `code_actions` (may apply edits), `reload` (restarts servers),
 * `request` (arbitrary LSP method), and `graph` (spawns the graphify watcher);
 * `lsp-readonly-actions.test.ts` pins that complement.
 */
export const LSP_READONLY_ACTIONS: ReadonlySet<string> = new Set([
	// Core language-server queries
	"diagnostics",
	"definition",
	"type_definition",
	"implementation",
	"references",
	"hover",
	"symbols",
	"status",
	"capabilities",
	"call_hierarchy",
	"type_hierarchy",
	// Derived analyses over the index / workspace files
	"inspect",
	"how_used",
	"call_sites_with_arg",
	"changed_symbols",
	"tests_for",
	"protocol",
	// Document extraction
	"fetch_section",
	"extract_code_blocks",
	"frontmatter_query",
	// AOSP / build-graph lookups
	"find_class",
	"find_service",
	"find_module",
	"build_deps",
	"build_graph",
	"sepolicy_analyze",
]);

export interface LspStartupServerInfo {
	name: string;
	status: "connecting" | "ready" | "error" | "available";
	fileTypes: string[];
	error?: string;
}

/** Result from warming up LSP servers */
export interface LspWarmupResult {
	servers: Array<LspStartupServerInfo & { status: "ready" | "error" }>;
}

/** Options for warming up LSP servers */
export interface LspWarmupOptions {
	/** Called when starting to connect to servers */
	onConnecting?: (serverNames: string[]) => void;
}

/**
 * Build a single ripgrep glob (with brace alternation) matching any of a
 * server's file types. Extensions (`.cs`) become `*.cs`; bare names pass
 * through. Used to probe whether a project actually contains files a server
 * can serve.
 */
export function lspFileTypeGlob(fileTypes: string[]): string {
	const parts = Array.from(new Set(fileTypes.map(ft => (ft.startsWith(".") ? `*${ft}` : ft))));
	return parts.length === 1 ? parts[0] : `{${parts.join(",")}}`;
}

/**
 * Whether the workspace contains at least one tracked file matching any of the
 * given file types. Uses the gitignore-aware native walker and short-circuits
 * on the first hit. Abort and scan failures both resolve to whatever was seen.
 */
export async function workspaceHasMatchingFileType(cwd: string, fileTypes: string[]): Promise<boolean> {
	if (fileTypes.length === 0) return false;
	const controller = new AbortController();
	let found = false;
	try {
		await grep(
			{
				// `.` matches any non-empty line — a cheap "file has content" probe
				// so FilesWithMatches mode enumerates files passing the glob filter.
				pattern: ".",
				path: cwd,
				glob: lspFileTypeGlob(fileTypes),
				mode: GrepOutputMode.FilesWithMatches,
				gitignore: true,
				hidden: false,
				signal: controller.signal,
			},
			(err, match) => {
				if (err) return;
				if (match?.path) {
					found = true;
					controller.abort();
				}
			},
		);
	} catch {
		// Our own abort (short-circuit) and genuine scan failures both land here;
		// `found` already reflects whether a matching file was seen.
	}
	return found;
}

/**
 * Servers eligible for eager warmup: root-marker + binary matched (via
 * `getLspServers`) AND the workspace actually contains a file of their file
 * types. Servers with no matching files stay configured and start lazily on
 * first file open — so a C# server whose root markers include the catch-all
 * `.git` no longer warms up in a repo that has no `.cs` files.
 */
async function selectWarmableLspServers(config: LspConfig, cwd: string): Promise<Array<[string, ServerConfig]>> {
	const candidates = getLspServers(config);
	if (candidates.length === 0) return [];
	const presence = await Promise.all(
		candidates.map(([, serverConfig]) => workspaceHasMatchingFileType(cwd, serverConfig.fileTypes)),
	);
	return candidates.filter((_, i) => presence[i]);
}

/**
 * Synchronous, un-gated snapshot of servers that match the project's root
 * markers + an available binary, shown immediately as "connecting". The
 * expensive file-presence gate runs in {@link warmupLspServers}; callers
 * reconcile this list against the warmup result (dropping servers that were
 * gated out) so startup is never blocked on a workspace scan.
 */

export function discoverStartupLspServers(
	cwd: string,
	status: LspStartupServerInfo["status"] = "connecting",
): LspStartupServerInfo[] {
	const config = loadConfig(cwd);
	return getLspServers(config).map(([name, serverConfig]) => ({
		name,
		status,
		fileTypes: serverConfig.fileTypes,
	}));
}

/**
 * Warm up LSP servers for a directory by connecting to all detected servers.
 * This should be called at startup to avoid cold-start delays.
 *
 * @param cwd - Working directory to detect and start servers for
 * @param options - Optional callbacks for progress reporting
 * @returns Status of each server that was started
 */
export async function warmupLspServers(cwd: string, options?: LspWarmupOptions): Promise<LspWarmupResult> {
	const config = loadConfig(cwd);
	setIdleTimeout(config.idleTimeoutMs);
	const servers: LspWarmupResult["servers"] = [];
	const lspServers = await selectWarmableLspServers(config, cwd);

	// Notify caller which servers we're connecting to
	if (lspServers.length > 0 && options?.onConnecting) {
		options.onConnecting(lspServers.map(([name]) => name));
	}

	// Start all detected servers in parallel with a short timeout
	// Servers that don't respond quickly will be initialized lazily on first use
	const results = await Promise.allSettled(
		lspServers.map(async ([name, serverConfig]) => {
			const client = await getOrCreateClient(serverConfig, cwd, serverConfig.warmupTimeoutMs ?? WARMUP_TIMEOUT_MS);
			return { name, client, fileTypes: serverConfig.fileTypes };
		}),
	);

	for (let i = 0; i < results.length; i++) {
		const result = results[i];
		const [name, serverConfig] = lspServers[i];
		if (result.status === "fulfilled") {
			servers.push({
				name: result.value.name,
				status: "ready",
				fileTypes: result.value.fileTypes,
			});
		} else {
			const errorMsg = result.reason?.message ?? String(result.reason);
			logger.warn("LSP server failed to start", { server: name, error: errorMsg });
			servers.push({
				name,
				status: "error",
				fileTypes: serverConfig.fileTypes,
				error: errorMsg,
			});
		}
	}

	return { servers };
}

/**
 * Get status of currently active LSP servers.
 */
export function getLspStatus(): LspServerStatus[] {
	return getActiveClients();
}

/**
 * Sync in-memory file content to all applicable LSP servers.
 * Sends didOpen (if new) or didChange (if already open).
 *
 * @param absolutePath - Absolute path to the file
 * @param content - The new file content
 * @param cwd - Working directory for LSP config resolution
 * @param servers - Servers to sync to
 */
export async function syncFileContent(
	absolutePath: string,
	content: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
	createMissing = true,
): Promise<void> {
	throwIfAborted(signal);
	await Promise.allSettled(
		servers.map(async ([_serverName, serverConfig]) => {
			throwIfAborted(signal);
			if (serverConfig.createClient) {
				return;
			}
			const client = createMissing
				? await getOrCreateClient(serverConfig, cwd, undefined, signal)
				: await getActiveOrPendingClient(serverConfig, cwd, signal);
			if (!client) return;
			throwIfAborted(signal);
			await syncContent(client, absolutePath, content, signal);
		}),
	);
	throwIfAborted(signal);
}

/**
 * Notify all LSP servers that a file was saved.
 * Assumes content was already synced via syncFileContent.
 *
 * @param absolutePath - Absolute path to the file
 * @param cwd - Working directory for LSP config resolution
 * @param servers - Servers to notify
 */
export async function notifyFileSaved(
	absolutePath: string,
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
	createMissing = true,
): Promise<void> {
	throwIfAborted(signal);
	await Promise.allSettled(
		servers.map(async ([_serverName, serverConfig]) => {
			throwIfAborted(signal);
			if (serverConfig.createClient) {
				return;
			}
			const client = createMissing
				? await getOrCreateClient(serverConfig, cwd, undefined, signal)
				: await getActiveOrPendingClient(serverConfig, cwd, signal);
			if (!client) return;
			await notifySaved(client, absolutePath, signal);
		}),
	);
	throwIfAborted(signal);
}

// Cache config per cwd to avoid repeated file I/O
export const configCache = new Map<string, LspConfig>();

export function getConfig(cwd: string): LspConfig {
	let config = configCache.get(cwd);
	if (!config) {
		config = loadConfig(cwd);
		configCache.set(cwd, config);
	}
	setIdleTimeout(config.idleTimeoutMs);
	return config;
}

function isCustomLinter(serverConfig: ServerConfig): boolean {
	return Boolean(serverConfig.createClient);
}

export function splitServers(servers: Array<[string, ServerConfig]>): {
	lspServers: Array<[string, ServerConfig]>;
	customLinterServers: Array<[string, ServerConfig]>;
} {
	const lspServers: Array<[string, ServerConfig]> = [];
	const customLinterServers: Array<[string, ServerConfig]> = [];
	for (const entry of servers) {
		if (isCustomLinter(entry[1])) {
			customLinterServers.push(entry);
		} else {
			lspServers.push(entry);
		}
	}
	return { lspServers, customLinterServers };
}

export function getLspServers(config: LspConfig): Array<[string, ServerConfig]> {
	return (Object.entries(config.servers) as Array<[string, ServerConfig]>).filter(
		([, serverConfig]) => !isCustomLinter(serverConfig),
	);
}

export function getLspServersForFile(config: LspConfig, filePath: string): Array<[string, ServerConfig]> {
	return getServersForFile(config, filePath).filter(([, serverConfig]) => !isCustomLinter(serverConfig));
}

export function getLspServerForFile(config: LspConfig, filePath: string): [string, ServerConfig] | null {
	const servers = getLspServersForFile(config, filePath);
	return servers.length > 0 ? servers[0] : null;
}

export function isProjectAwareLspServer(serverConfig: ServerConfig): boolean {
	return !serverConfig.createClient && !serverConfig.isLinter;
}

/** True when an LSP error indicates the server doesn't implement the requested method. */
export function isMethodNotFoundError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const msg = err.message.toLowerCase();
	return (
		msg.includes("method not found") ||
		msg.includes("unhandled method") ||
		msg.includes("not supported") ||
		msg.includes("-32601")
	);
}

export async function reloadServer(client: LspClient, serverName: string, signal?: AbortSignal): Promise<string> {
	throwIfAborted(signal);
	// rust-analyzer exposes a real reload request. Only rust-analyzer implements
	// it, so gate the request on the binary (or registered name) rather than
	// probing every server: some servers (Roslyn) crash the whole process on an
	// unknown method instead of replying with method-not-found — killing the
	// server `lsp reload` was meant to refresh (issue #8571, dotnet/roslyn#84890).
	// A caller cancel or tool timeout must propagate, never be mistaken for an
	// unsupported method and swallowed into a bogus "Restarted" (issue #6369).
	if (isRustAnalyzerClient(client) || serverName === "rust-analyzer") {
		try {
			await sendRequest(client, "rust-analyzer/reloadWorkspace", undefined, signal);
			return `Reloaded ${serverName}`;
		} catch (err) {
			throwIfAborted(signal);
			if (!isMethodNotFoundError(err)) throw err;
			// Method not supported — fall through to the generic reload.
		}
	}
	// workspace/didChangeConfiguration is a notification per spec; sending it
	// as a request hangs until the tool deadline on servers that route it to
	// the notification handler and never respond.
	try {
		await sendNotification(client, "workspace/didChangeConfiguration", { settings: {} }, signal);
		return `Reloaded ${serverName}`;
	} catch {
		throwIfAborted(signal);
		// The reload notification could not be delivered — the connection is
		// wedged or the process already died. Tear the client down (removing it
		// from the registry by identity and awaiting confirmed process exit) so
		// the next request cold-starts a fresh client. A kill that never confirms
		// exit is not a restart: surface the teardown failure truthfully.
		//
		// On a broker-shared link a per-session teardown only detaches this
		// process while the wedged server keeps serving everyone else — ask the
		// mux to kill the shared server first (best-effort; it also severs us).
		if (client.proc.sharedMux) {
			await sendNotification(client, MUX_RESTART_METHOD, undefined, AbortSignal.timeout(2_000)).catch(() => {});
		}
		if (!(await shutdownClientInstance(client))) {
			throw new Error(`Failed to restart ${serverName}: server process did not exit after kill`);
		}
		return `Restarted ${serverName}`;
	}
}
