import path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { ToolAbortError, throwIfAborted } from "../../tools/tool-errors";
import { getOrCreateClient, sendRequest } from "../client";
import type { LspGraphFormatInput } from "../render";
import { getConfig, getLspServers } from "../servers";
import type { SymbolInformation } from "../types";
import { uriToFile } from "../utils";
import { bfsSubgraph } from "./bfs";
import { loadGraph } from "./reader";
import { renderFallThrough, renderGraphResult } from "./render";
import { resolveFocal, type WorkspaceSymbolFn, type WorkspaceSymbolHit } from "./resolve-focal";
import { checkStaleness } from "./staleness";
import { ensureGraphifyWatcher, type WatcherStatus } from "./watcher";

export const DEFAULT_GRAPH_DEPTH = 2;
export const MAX_GRAPH_DEPTH = 5;
export const DEFAULT_GRAPH_KINDS: readonly string[] = ["call", "contain", "import", "type", "use"];

export function clampGraphDepth(depth: number | undefined): number {
	if (typeof depth !== "number" || !Number.isFinite(depth)) return DEFAULT_GRAPH_DEPTH;
	const intDepth = Math.trunc(depth);
	if (intDepth < 1) return 1;
	if (intDepth > MAX_GRAPH_DEPTH) return MAX_GRAPH_DEPTH;
	return intDepth;
}

export function normalizeKinds(kinds: string[] | string | undefined): string[] {
	if (kinds === undefined) return [...DEFAULT_GRAPH_KINDS];
	if (typeof kinds === "string") {
		const trimmed = kinds.trim();
		return trimmed ? [trimmed] : [...DEFAULT_GRAPH_KINDS];
	}
	const filtered = kinds.map(k => k.trim()).filter(k => k.length > 0);
	return filtered.length > 0 ? filtered : [...DEFAULT_GRAPH_KINDS];
}

export async function runLspGraph(
	cwd: string,
	opts: { focal: string; depth: number; kinds: string[] },
	signal?: AbortSignal,
): Promise<LspGraphFormatInput> {
	const watcher = await ensureGraphifyWatcher(cwd).catch((err): WatcherStatus => {
		logger.debug("lsp graph: ensureGraphifyWatcher failed", {
			cwd,
			error: err instanceof Error ? err.message : String(err),
		});
		return { kind: "unavailable", reason: err instanceof Error ? err.message : String(err) };
	});

	const index = await loadGraph(cwd);
	if (!index) {
		return {
			kind: "fall_through",
			result: renderFallThrough("graphify-out/graph.json missing", watcher),
		};
	}

	const staleness = await checkStaleness(cwd).catch(err => {
		logger.debug("lsp graph: checkStaleness failed", {
			cwd,
			error: err instanceof Error ? err.message : String(err),
		});
		return { kind: "unknown" as const, reason: err instanceof Error ? err.message : String(err) };
	});

	const lspWorkspaceSymbol: WorkspaceSymbolFn = async (q: string): Promise<WorkspaceSymbolHit[]> => {
		const out: WorkspaceSymbolHit[] = [];
		const config = getConfig(cwd);
		const servers = getLspServers(config);
		for (const [, serverConfig] of servers) {
			throwIfAborted(signal);
			try {
				const client = await getOrCreateClient(serverConfig, cwd);
				const result = (await sendRequest(client, "workspace/symbol", { query: q }, signal)) as
					| SymbolInformation[]
					| null;
				if (!result) continue;
				for (const sym of result) {
					if (sym.name !== q) continue;
					const file = uriToFile(sym.location.uri);
					const rel = path.relative(cwd, file);
					out.push({
						name: sym.name,
						file: rel || file,
						line: sym.location.range.start.line + 1,
						character: sym.location.range.start.character,
					});
				}
			} catch (err) {
				if (err instanceof ToolAbortError || signal?.aborted) throw err;
				logger.debug("lsp graph: workspace/symbol failed", {
					query: q,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return out;
	};

	const resolved = await resolveFocal(index, opts.focal, lspWorkspaceSymbol);
	if (resolved.kind === "ambiguous") {
		return { kind: "ambiguous", candidates: resolved.candidates };
	}
	if (resolved.kind === "missing") {
		return { kind: "missing", reason: resolved.reason };
	}

	const subgraph = bfsSubgraph(index, resolved.node.id, { depth: opts.depth, kinds: opts.kinds });
	const result = renderGraphResult({
		focal: resolved.node,
		depth: opts.depth,
		nodes: subgraph.nodes,
		edges: subgraph.edges,
		hyperedges: subgraph.hyperedges,
		hops: subgraph.hops,
		exhausted: subgraph.exhausted,
		manifestMtime: index.manifestMtime,
		watcher,
		staleness,
	});
	return { kind: "ok", result };
}
