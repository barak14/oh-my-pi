import type { WorkspaceLspServer } from "@omp-desktop/protocol";
import {
	ensureFileOpen,
	getActiveClients,
	getLspClientError,
	getOrCreateClient,
	pullDocumentDiagnostics,
	sendRequest,
	supportsDocumentDiagnostics,
	syncContent,
} from "../../../lsp/client";
import { detectLspServers, getServersForFile, loadConfig } from "../../../lsp/config";
import type { LspClient, ServerConfig } from "../../../lsp/types";
import { fileToUri } from "../../../lsp/utils";
import { resolveInside } from "./paths";

const REQUEST_TIMEOUT_MS = 30_000;
const PUSH_DIAGNOSTICS_SETTLE_MS = 3_000;
const PUSH_DIAGNOSTICS_POLL_MS = 100;

class InvalidLspRequestError extends Error {
	readonly code = "invalid_request";

	constructor(method: string) {
		super(`LSP method is not allowed: ${method}`);
		this.name = "InvalidLspRequestError";
	}
}

function matchingServers(root: string, absPath: string): Array<[string, ServerConfig]> {
	return getServersForFile(loadConfig(root), absPath).filter(([, serverConfig]) => !serverConfig.createClient);
}

function assertAllowedMethod(method: string): void {
	if (method.startsWith("textDocument/did")) throw new InvalidLspRequestError(method);
	if (
		method.startsWith("textDocument/") ||
		method.startsWith("callHierarchy/") ||
		method.startsWith("typeHierarchy/") ||
		method === "completionItem/resolve"
	) {
		return;
	}
	throw new InvalidLspRequestError(method);
}
/**
 * Rewrite `params.textDocument.uri` to this process's canonical URI for the
 * document. Clients build their own `file://` URIs whose percent-encoding can
 * differ from {@link fileToUri}'s; strict servers reject requests naming a URI
 * they never saw opened.
 */
function withCanonicalUri(params: unknown, uri: string): unknown {
	if (!params || typeof params !== "object") return params;
	const record = params as Record<string, unknown>;
	if (!record.textDocument || typeof record.textDocument !== "object") return params;
	return { ...record, textDocument: { ...record.textDocument, uri } };
}

async function waitForPushDiagnostics(client: LspClient, uri: string): Promise<void> {
	const deadline = Date.now() + PUSH_DIAGNOSTICS_SETTLE_MS;
	while (!client.diagnostics.has(uri) && Date.now() < deadline) {
		await Bun.sleep(PUSH_DIAGNOSTICS_POLL_MS);
	}
}

export function servers(root: string): { servers: WorkspaceLspServer[] } {
	const runtimeByCommand = new Map(
		getActiveClients()
			.filter(server => server.cwd === root)
			.map(server => [server.name, server] as const),
	);
	const servers = detectLspServers(root).map(({ name, config, resolvedCommand, detail }): WorkspaceLspServer => {
		const runtime = runtimeByCommand.get(config.command);
		const failure = runtime ? null : getLspClientError(config, root);
		return {
			name,
			status: resolvedCommand ? (runtime?.status ?? (failure ? "error" : "available")) : "missing",
			command: resolvedCommand ?? config.command,
			args: config.args ?? [],
			fileTypes: config.fileTypes,
			detail: resolvedCommand ? (runtime?.detail ?? failure) : detail,
		};
	});
	return { servers };
}

export async function sync(root: string, relPath: string, content?: string): Promise<{ servers: string[] }> {
	const absPath = resolveInside(root, relPath);
	const servers = await Promise.all(
		matchingServers(root, absPath).map(async ([name, serverConfig]) => {
			try {
				const client = await getOrCreateClient(serverConfig, root);
				if (content !== undefined) await syncContent(client, absPath, content);
				else await ensureFileOpen(client, absPath);
				return name;
			} catch {
				return null;
			}
		}),
	);
	return { servers: servers.filter((name): name is string => name !== null) };
}

export async function rpc(
	root: string,
	relPath: string,
	method: string,
	params: unknown,
): Promise<{ results: Array<{ server: string; result: unknown }> }> {
	assertAllowedMethod(method);
	const absPath = resolveInside(root, relPath);
	const uri = fileToUri(absPath);
	const results = await Promise.all(
		matchingServers(root, absPath).map(async ([server, serverConfig]) => {
			try {
				const client = await getOrCreateClient(serverConfig, root);
				await ensureFileOpen(client, absPath);
				const result = await sendRequest(
					client,
					method,
					withCanonicalUri(params, uri),
					undefined,
					REQUEST_TIMEOUT_MS,
				);
				return { server, result };
			} catch {
				return null;
			}
		}),
	);
	return { results: results.filter((result): result is { server: string; result: unknown } => result !== null) };
}

export async function diagnostics(
	root: string,
	relPath: string,
): Promise<{ diagnostics: Array<{ server: string; items: unknown[] }> }> {
	const absPath = resolveInside(root, relPath);
	const uri = fileToUri(absPath);
	const diagnostics = await Promise.all(
		matchingServers(root, absPath).map(async ([server, serverConfig]) => {
			try {
				const client = await getOrCreateClient(serverConfig, root);
				await ensureFileOpen(client, absPath);
				if (supportsDocumentDiagnostics(client)) await pullDocumentDiagnostics(client, uri);
				else await waitForPushDiagnostics(client, uri);
				return { server, items: client.diagnostics.get(uri)?.diagnostics ?? [] };
			} catch {
				return null;
			}
		}),
	);
	return { diagnostics: diagnostics.filter(result => result !== null) };
}
