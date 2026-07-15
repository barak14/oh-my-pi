/**
 * gRPC consumers runner — aggregate audit (server impls + per-RPC
 * client callers) for a service.
 *
 * For each RPC of the service (or a `methods?: string[]` filter), runs
 * the call-sites shape; in parallel runs the implementations shape.
 * Renders both halves in one block via `formatConsumerAudit`. When the
 * filter list is empty (i.e. every RPC is audited) and an RPC has no
 * callers, surfaces it under "RPCs with no callers (deprecation
 * candidates)".
 */

import { getClientByLanguage, getClientByLanguages, sendRequest } from "../../client";
import type { Location, LocationLink, LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { compdbRecipeForVersion, detectAospVersion } from "../aosp-detect";
import { buildAcceptableContainers } from "./call-sites";
import { type GrpcIndex, getGrpcIndex, toProtoIndexView } from "./index-scanner";
import { parseGrpcTarget } from "./parse-target";
import { classifyStubHits, lastSegment, lookupByName } from "./resolver";
import { type StubLanguage, type StubName, stubNamesFor } from "./stub-names";

export interface GrpcConsumersInput {
	target: string;
	methods?: string[];
}

export interface GrpcConsumersContext {
	cwd: string;
	signal?: AbortSignal;
}

interface RpcCallerRow {
	rpc: string;
	callers: Location[];
}

interface ImplLoc {
	stub: StubName;
	file: string;
	line: number;
	col: number;
}

const STUB_LANG_LIST: ReadonlyArray<string> = ["java", "kotlin", "cpp", "typescript"];

const STUB_LANG_TO_LSP: Record<StubLanguage, string> = {
	java: "java",
	kotlin: "kotlin",
	cpp: "cpp",
	ts: "typescript",
};

export async function runGrpcConsumers(input: GrpcConsumersInput, ctx: GrpcConsumersContext): Promise<string> {
	const parsed = parseGrpcTarget(input.target);
	if ("error" in parsed) return `grpc: ${parsed.error}`;

	const index = await getGrpcIndex(ctx.cwd, ctx.signal);
	const view = toProtoIndexView(index);
	const lookup = lookupByName(view, parsed.fqn);
	if (!lookup) return describeLookupFailure(input.target, index);
	if ("ambiguous" in lookup) return describeAmbiguous(lookup.ambiguous);
	if (lookup.decl.kind !== "service") {
		const kind = lookup.decl.kind === "message-forward" ? "message" : "enum";
		return `'${lookup.decl.fqn}' is a ${kind}, not a service — only services have consumers.`;
	}

	const svc = lookup.decl;
	const known = new Set(svc.methods.map(m => m.name));
	const requested = (
		input.methods && input.methods.length > 0
			? input.methods.filter((s, i, a) => a.indexOf(s) === i)
			: svc.methods.map(m => m.name)
	) as string[];
	const filtered = !!(input.methods && input.methods.length > 0);

	if (filtered) {
		const unknown = requested.filter(m => !known.has(m));
		if (unknown.length > 0) {
			return [
				`Unknown RPC method(s) on ${svc.fqn}: ${unknown.join(", ")}.`,
				`Known methods: ${svc.methods.map(m => m.name).join(", ") || "(none)"}.`,
			].join("\n");
		}
	}

	const stubs = stubNamesFor(svc);
	const acceptableContainers = buildAcceptableContainers(svc, stubs);
	const clients = getClientByLanguages(STUB_LANG_LIST);

	if (clients.length === 0) {
		const recipe = compdbRecipeForVersion(await detectAospVersion(ctx.cwd));
		const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
		return [
			`No language server is active for any of: ${STUB_LANG_LIST.join(", ")}.`,
			`Cannot audit consumers of '${svc.fqn}' without at least one of jdtls / kotlin-lsp / clangd / tsserver running.`,
			``,
			`Stub classes the audit would target:`,
			stubList,
			``,
			`Recipe (build the AOSP tree to populate the language servers' indices):`,
			recipe,
		].join("\n");
	}

	const [perRpc, implResult] = await Promise.all([
		collectPerRpcCallers(clients, requested, acceptableContainers, ctx.signal),
		collectImplsAndCount(clients, stubs, ctx.signal),
	]);
	const impls = implResult.impls;
	const matchedStubCount = implResult.matchedStubCount;

	// Stable ordering: by requested order.
	const orderIndex = new Map<string, number>();
	requested.forEach((m, i) => {
		orderIndex.set(m, i);
	});
	perRpc.sort((a, b) => (orderIndex.get(a.rpc) ?? 0) - (orderIndex.get(b.rpc) ?? 0));

	return formatConsumerAudit(svc.fqn, perRpc, impls, matchedStubCount, filtered);
}

async function collectPerRpcCallers(
	clients: ReadonlyArray<LspClient>,
	requested: ReadonlyArray<string>,
	acceptableContainers: Set<string>,
	signal: AbortSignal | undefined,
): Promise<RpcCallerRow[]> {
	const rows: RpcCallerRow[] = [];
	await Promise.all(
		requested.map(async rpc => {
			const camel = rpc.charAt(0).toLowerCase() + rpc.slice(1);
			const queries = camel === rpc ? [rpc] : [rpc, camel];
			const hits: Array<{ client: LspClient; hit: SymbolInformation }> = [];
			await Promise.all(
				clients.map(async client => {
					await Promise.all(
						queries.map(async q => {
							const r = await safeWorkspaceSymbol(client, q, signal);
							for (const h of r) hits.push({ client, hit: h });
						}),
					);
				}),
			);
			const decls = hits.filter(({ hit }) => {
				if (hit.containerName && acceptableContainers.has(hit.containerName)) return true;
				if (acceptableContainers.has(hit.name)) return true;
				return false;
			});
			const refs: Location[] = [];
			await Promise.all(
				decls.map(async ({ client, hit }) => {
					const r = await safeReferences(client, hit.location, signal);
					refs.push(...r);
				}),
			);
			const seen = new Set<string>();
			const unique: Location[] = [];
			for (const loc of refs) {
				const file = uriToFile(loc.uri);
				const key = `${file}:${loc.range.start.line}`;
				if (seen.has(key)) continue;
				seen.add(key);
				unique.push(loc);
			}
			rows.push({ rpc, callers: unique });
		}),
	);
	return rows;
}

interface ImplResult {
	impls: ImplLoc[];
	matchedStubCount: number;
}

async function collectImplsAndCount(
	clients: ReadonlyArray<LspClient>,
	stubs: ReadonlyArray<StubName>,
	signal: AbortSignal | undefined,
): Promise<ImplResult> {
	const queries = new Set<string>(stubs.map(s => lastSegment(s.fqn)));
	const allHits: SymbolInformation[] = [];
	await Promise.all(
		clients.map(async client => {
			await Promise.all(
				[...queries].map(async q => {
					const hits = await safeWorkspaceSymbol(client, q, signal);
					allHits.push(...hits);
				}),
			);
		}),
	);
	const classified = classifyStubHits(allHits, stubs);
	const impls: ImplLoc[] = [];
	const tasks: Promise<void>[] = [];
	for (const [stub, hits] of classified.matched) {
		for (const hit of hits) {
			tasks.push(
				(async () => {
					const target = STUB_LANG_TO_LSP[stub.language];
					const matches = getClientByLanguage(target);
					const client = matches[0] ?? clients[0];
					if (!client) return;
					const locs = await safeImplementation(client, hit.location, signal);
					for (const loc of locs) {
						impls.push({
							stub,
							file: uriToFile(loc.uri),
							line: loc.range.start.line + 1,
							col: loc.range.start.character + 1,
						});
					}
				})(),
			);
		}
	}
	await Promise.all(tasks);

	// Dedupe by file:line:col.
	const seen = new Set<string>();
	const unique: ImplLoc[] = [];
	for (const i of impls) {
		const key = `${i.file}:${i.line}:${i.col}`;
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(i);
	}
	return { impls: unique, matchedStubCount: classified.matched.size };
}

/** Pure formatter — exported so tests can pin shape independently of the LSP fan-out. */
export function formatConsumerAudit(
	serviceFqn: string,
	perRpc: ReadonlyArray<RpcCallerRow>,
	implementations: ReadonlyArray<ImplLoc>,
	matchedStubCount: number,
	filtered: boolean,
): string {
	const totalCallers = perRpc.reduce((n, row) => n + row.callers.length, 0);
	const rpcCount = perRpc.length;
	const headerScope = filtered ? ` (filtered to ${rpcCount} RPC${rpcCount === 1 ? "" : "s"})` : "";
	const lines: string[] = [
		`consumers of \`${serviceFqn}\`${headerScope} — ${totalCallers} caller${totalCallers === 1 ? "" : "s"} across ${rpcCount} RPC${rpcCount === 1 ? "" : "s"}, ${implementations.length} server impl(s)`,
	];

	if (implementations.length === 0) {
		lines.push(``, `server implementations: (none in the LSP index — generated stubs may not be built yet)`);
	} else {
		lines.push(``, `server implementations (${implementations.length} via ${matchedStubCount} stub class(es)):`);
		for (const i of implementations) {
			lines.push(`  ${i.file}:${i.line}:${i.col}  via ${i.stub.kind}/${i.stub.language}`);
		}
	}

	lines.push(``, `client call sites by RPC:`);
	const noCallers: string[] = [];
	for (const row of perRpc) {
		if (row.callers.length === 0) {
			noCallers.push(row.rpc);
			continue;
		}
		lines.push(`  ${row.rpc} — ${row.callers.length} call${row.callers.length === 1 ? "" : "s"}:`);
		for (const c of row.callers) {
			lines.push(`    ${uriToFile(c.uri)}:${c.range.start.line + 1}:${c.range.start.character + 1}`);
		}
	}
	if (!filtered && noCallers.length > 0) {
		lines.push(``, `RPCs with no callers (deprecation candidates):`);
		for (const m of noCallers) lines.push(`  ${m}`);
	}
	return lines.join("\n");
}

async function safeWorkspaceSymbol(
	client: LspClient,
	query: string,
	signal: AbortSignal | undefined,
): Promise<SymbolInformation[]> {
	try {
		const result = (await sendRequest(client, "workspace/symbol", { query }, signal)) as SymbolInformation[] | null;
		return result ?? [];
	} catch {
		return [];
	}
}

async function safeReferences(client: LspClient, at: Location, signal: AbortSignal | undefined): Promise<Location[]> {
	try {
		const result = (await sendRequest(
			client,
			"textDocument/references",
			{
				textDocument: { uri: at.uri },
				position: at.range.start,
				context: { includeDeclaration: false },
			},
			signal,
		)) as Location[] | null;
		return result ?? [];
	} catch {
		return [];
	}
}

async function safeImplementation(
	client: LspClient,
	at: Location,
	signal: AbortSignal | undefined,
): Promise<Location[]> {
	try {
		const result = (await sendRequest(
			client,
			"textDocument/implementation",
			{
				textDocument: { uri: at.uri },
				position: at.range.start,
			},
			signal,
		)) as Location | Location[] | LocationLink | LocationLink[] | null;
		return normalizeLocations(result);
	} catch {
		return [];
	}
}

function normalizeLocations(result: Location | Location[] | LocationLink | LocationLink[] | null): Location[] {
	if (!result) return [];
	const raw = Array.isArray(result) ? result : [result];
	const out: Location[] = [];
	for (const loc of raw) {
		if ("uri" in loc) {
			out.push(loc);
			continue;
		}
		if ("targetUri" in loc) {
			out.push({ uri: loc.targetUri, range: loc.targetSelectionRange ?? loc.targetRange });
		}
	}
	return out;
}

function describeLookupFailure(target: string, index: GrpcIndex): string {
	if (index.stats.filesScanned === 0) {
		return `No proto service named '${target}' — the gRPC index is empty (no .proto files found in this workspace).`;
	}
	return `No proto service named '${target}' in the workspace index (${index.stats.filesScanned} file(s) scanned, ${index.stats.services} service(s)).`;
}

function describeAmbiguous(matches: ReadonlyArray<{ file: { path?: string }; decl: { fqn: string } }>): string {
	const lines: string[] = [`Ambiguous gRPC name — ${matches.length} matching declaration(s):`];
	for (const m of matches) lines.push(`  - ${m.decl.fqn}  (${m.file.path ?? "?"})`);
	lines.push(`Re-query with the fully-qualified name to disambiguate.`);
	return lines.join("\n");
}
