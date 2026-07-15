/**
 * gRPC implementations runner.
 *
 * Resolves the target service via the `.proto` index, fans out
 * workspace-symbol queries on `lastSegment(stub.fqn)` against every
 * jdtls / kotlin-lsp / clangd / tsserver session that is active, then
 * pivots each matched stub via `textDocument/implementation` to find
 * the concrete server-side impl(s).
 *
 * No-LSPs / no-stubs paths surface the version-aware AOSP compdb
 * recipe (same shape as HIDL post-Phase 3).
 */

import { getClientByLanguage, getClientByLanguages, sendRequest } from "../../client";
import type { Location, LocationLink, LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { compdbRecipeForVersion, detectAospVersion } from "../aosp-detect";
import { type GrpcIndex, getGrpcIndex, toProtoIndexView } from "./index-scanner";
import { parseGrpcTarget } from "./parse-target";
import type { ProtoService } from "./parser";
import { classifyStubHits, lastSegment, lookupByName } from "./resolver";
import { type StubLanguage, type StubName, stubNamesFor } from "./stub-names";

export interface GrpcImplementationsInput {
	target: string;
}

export interface GrpcImplementationsContext {
	cwd: string;
	signal?: AbortSignal;
}

interface ImplementationHit {
	stub: StubName;
	file: string;
	line: number;
	col: number;
}

const STUB_LANG_TO_LSP: Record<StubLanguage, string> = {
	java: "java",
	kotlin: "kotlin",
	cpp: "cpp",
	ts: "typescript",
};

const STUB_LANG_LIST: ReadonlyArray<string> = ["java", "kotlin", "cpp", "typescript"];

export async function runGrpcImplementations(
	input: GrpcImplementationsInput,
	ctx: GrpcImplementationsContext,
): Promise<string> {
	const parsed = parseGrpcTarget(input.target);
	if ("error" in parsed) return `grpc: ${parsed.error}`;

	const index = await getGrpcIndex(ctx.cwd, ctx.signal);
	const view = toProtoIndexView(index);
	const lookup = lookupByName(view, parsed.fqn);
	if (!lookup) return describeLookupFailure(input.target, index);
	if ("ambiguous" in lookup) return describeAmbiguousService(lookup.ambiguous);
	if (lookup.decl.kind !== "service") {
		const kind = lookup.decl.kind === "message-forward" ? "message" : "enum";
		return `'${lookup.decl.fqn}' is a ${kind}, not a service — only services have server implementations.`;
	}

	const svc = lookup.decl;
	const stubs = stubNamesFor(svc);

	const clients = getClientByLanguages(STUB_LANG_LIST);
	if (clients.length === 0) {
		return describeNoLsps(svc, stubs, await detectAospVersion(ctx.cwd));
	}

	const allHits = await collectStubHits(clients, stubs, ctx.signal);
	const classified = classifyStubHits(allHits, stubs);
	if (classified.matched.size === 0) {
		return describeTreeNotBuilt(svc, stubs, await detectAospVersion(ctx.cwd));
	}

	const impls = await collectImplementations(clients, classified.matched, ctx.signal);
	const seen = new Set<string>();
	const deduped: ImplementationHit[] = [];
	for (const hit of impls) {
		const key = `${hit.file}:${hit.line}:${hit.col}`;
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(hit);
	}
	deduped.sort(sortImpls);

	const matchedStubCount = classified.matched.size;
	if (deduped.length === 0) {
		return [
			`Found gRPC stub class(es) for '${svc.fqn}' but no concrete impls via \`textDocument/implementation\`.`,
			`  matched stubs: ${matchedStubCount}`,
			`Stubs found (run \`lsp implementation\` at any of these to dig deeper):`,
			...stubLocationLines(classified.matched),
		].join("\n");
	}

	const lines: string[] = [
		`implementations of \`${svc.fqn}\` — ${deduped.length} hit(s) via ${matchedStubCount} stub class(es)`,
	];
	for (const hit of deduped) {
		lines.push(`  ${hit.file}:${hit.line}:${hit.col}  via ${hit.stub.kind}/${hit.stub.language}`);
	}
	return lines.join("\n");
}

async function collectStubHits(
	clients: ReadonlyArray<LspClient>,
	stubs: ReadonlyArray<StubName>,
	signal: AbortSignal | undefined,
): Promise<SymbolInformation[]> {
	const queries = new Set<string>(stubs.map(s => lastSegment(s.fqn)));
	const out: SymbolInformation[] = [];
	await Promise.all(
		clients.map(async client => {
			await Promise.all(
				[...queries].map(async q => {
					const hits = await safeWorkspaceSymbol(client, q, signal);
					out.push(...hits);
				}),
			);
		}),
	);
	return out;
}

async function collectImplementations(
	clients: ReadonlyArray<LspClient>,
	matched: ReadonlyMap<StubName, SymbolInformation[]>,
	signal: AbortSignal | undefined,
): Promise<ImplementationHit[]> {
	const out: ImplementationHit[] = [];
	const tasks: Promise<void>[] = [];
	for (const [stub, hits] of matched) {
		for (const hit of hits) {
			tasks.push(
				(async () => {
					const client = pickClientForLanguage(clients, stub.language);
					if (!client) return;
					const locations = await safeImplementation(client, hit.location, signal);
					for (const loc of locations) {
						const file = uriToFile(loc.uri);
						out.push({
							stub,
							file,
							line: loc.range.start.line + 1,
							col: loc.range.start.character + 1,
						});
					}
				})(),
			);
		}
	}
	await Promise.all(tasks);
	return out;
}

function pickClientForLanguage(_clients: ReadonlyArray<LspClient>, lang: StubLanguage): LspClient | null {
	const target = STUB_LANG_TO_LSP[lang];
	const matches = getClientByLanguage(target);
	return matches[0] ?? null;
}

function stubLocationLines(matched: ReadonlyMap<StubName, SymbolInformation[]>): string[] {
	const lines: string[] = [];
	for (const [stub, hits] of matched) {
		for (const hit of hits) {
			const file = uriToFile(hit.location.uri);
			lines.push(
				`  ${file}:${hit.location.range.start.line + 1}:${hit.location.range.start.character + 1}  ${stub.fqn} (${stub.kind}/${stub.language})`,
			);
		}
	}
	return lines;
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

function sortImpls(a: ImplementationHit, b: ImplementationHit): number {
	if (a.file !== b.file) return a.file < b.file ? -1 : 1;
	if (a.line !== b.line) return a.line - b.line;
	return a.col - b.col;
}

function describeNoLsps(
	svc: ProtoService,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`No language server is active for any of: ${STUB_LANG_LIST.join(", ")}.`,
		`Cannot resolve gRPC implementations of '${svc.fqn}' without at least one of jdtls / kotlin-lsp / clangd / tsserver running.`,
		``,
		`Stub classes the implementations search would target:`,
		stubList,
		``,
		`Recipe (build the AOSP tree to populate clangd's compile_commands.json + Java/Kotlin stubs):`,
		recipe,
	].join("\n");
}

function describeTreeNotBuilt(
	svc: ProtoService,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`Resolved gRPC service ${svc.fqn}, but none of its generated stub classes were found in the LSP index.`,
		`This usually means the AOSP tree (or the proto codegen step) hasn't been built — jdtls / kotlin-lsp / clangd / tsserver can't see the generated stubs yet.`,
		``,
		`Recipe (build the AOSP tree to populate the language servers' indices):`,
		recipe,
		``,
		`Stub classes searched:`,
		stubList,
	].join("\n");
}

function describeLookupFailure(target: string, index: GrpcIndex): string {
	if (index.stats.filesScanned === 0) {
		return `No proto service named '${target}' — the gRPC index is empty (no .proto files found in this workspace).`;
	}
	return `No proto service named '${target}' in the workspace index (${index.stats.filesScanned} file(s) scanned, ${index.stats.services} service(s)).`;
}

function describeAmbiguousService(matches: ReadonlyArray<{ file: { path?: string }; decl: { fqn: string } }>): string {
	const lines: string[] = [`Ambiguous gRPC name — ${matches.length} matching declaration(s):`];
	for (const m of matches) {
		lines.push(`  - ${m.decl.fqn}  (${m.file.path ?? "?"})`);
	}
	lines.push(`Re-query with the fully-qualified name to disambiguate.`);
	return lines.join("\n");
}
