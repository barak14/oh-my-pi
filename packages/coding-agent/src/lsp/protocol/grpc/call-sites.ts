/**
 * gRPC call-sites runner.
 *
 * Resolves the target service via the `.proto` index, runs a
 * workspace-symbol search for the RPC method name (PascalCase + the
 * lowerCamelCase form generated Java/Kotlin clients use), filters the
 * hits to those whose `containerName` is one of the generated stub
 * containers, then pivots each declaration site via
 * `textDocument/references` to find every client-side caller.
 *
 * Dedupes by `uri:line` (same-line different-cols are typically
 * arg-position duplicates of the same call).
 */

import { getClientByLanguages, sendRequest } from "../../client";
import type { Location, LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { compdbRecipeForVersion, detectAospVersion } from "../aosp-detect";
import { type GrpcIndex, getGrpcIndex, toProtoIndexView } from "./index-scanner";
import { parseGrpcTarget } from "./parse-target";
import type { ProtoService } from "./parser";
import { lastSegment, lookupByName } from "./resolver";
import { type StubName, stubNamesFor } from "./stub-names";

export interface GrpcCallSitesInput {
	target: string;
	method: string;
}

export interface GrpcCallSitesContext {
	cwd: string;
	signal?: AbortSignal;
}

const STUB_LANG_LIST: ReadonlyArray<string> = ["java", "kotlin", "cpp", "typescript"];

export async function runGrpcCallSites(input: GrpcCallSitesInput, ctx: GrpcCallSitesContext): Promise<string> {
	const parsed = parseGrpcTarget(input.target);
	if ("error" in parsed) return `grpc: ${parsed.error}`;
	if (!input.method || input.method.trim().length === 0) {
		return `grpc: 'method' is required for callSites (the RPC name on '${parsed.fqn}').`;
	}

	const index = await getGrpcIndex(ctx.cwd, ctx.signal);
	const view = toProtoIndexView(index);
	const lookup = lookupByName(view, parsed.fqn);
	if (!lookup) return describeLookupFailure(input.target, index);
	if ("ambiguous" in lookup) return describeAmbiguous(lookup.ambiguous);
	if (lookup.decl.kind !== "service") {
		const kind = lookup.decl.kind === "message-forward" ? "message" : "enum";
		return `'${lookup.decl.fqn}' is a ${kind}, not a service — call-sites only applies to services.`;
	}

	const svc = lookup.decl;
	const method = input.method.trim();
	const known = svc.methods.some(m => m.name === method);
	if (!known) {
		const list = svc.methods.map(m => m.name).join(", ") || "(none)";
		return `RPC method '${method}' is not declared on ${svc.fqn}. Known methods: ${list}.`;
	}

	const stubs = stubNamesFor(svc);
	const acceptableContainers = buildAcceptableContainers(svc, stubs);

	const clients = getClientByLanguages(STUB_LANG_LIST);
	if (clients.length === 0) {
		return describeNoLsps(svc, stubs, await detectAospVersion(ctx.cwd));
	}

	const camel = method.charAt(0).toLowerCase() + method.slice(1);
	const queries = camel === method ? [method] : [method, camel];

	const allHits: Array<{ client: LspClient; hit: SymbolInformation }> = [];
	await Promise.all(
		clients.map(async client => {
			await Promise.all(
				queries.map(async q => {
					const hits = await safeWorkspaceSymbol(client, q, ctx.signal);
					for (const hit of hits) allHits.push({ client, hit });
				}),
			);
		}),
	);

	const declSites = allHits.filter(({ hit }) => {
		if (hit.containerName && acceptableContainers.has(hit.containerName)) return true;
		if (acceptableContainers.has(hit.name)) return true;
		return false;
	});

	if (declSites.length === 0) {
		return describeTreeNotBuilt(svc, method, stubs, await detectAospVersion(ctx.cwd));
	}

	const refs: Location[] = [];
	await Promise.all(
		declSites.map(async ({ client, hit }) => {
			const refLocs = await safeReferences(client, hit.location, ctx.signal);
			refs.push(...refLocs);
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
	unique.sort(sortLocations);

	const header = `call sites of \`${svc.fqn}.${method}\` — ${unique.length} location(s) across ${declSites.length} decl site(s)`;
	const body = unique.map(
		loc => `  ${uriToFile(loc.uri)}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`,
	);
	return [header, ...body].join("\n");
}

export function buildAcceptableContainers(svc: ProtoService, stubs: ReadonlyArray<StubName>): Set<string> {
	const out = new Set<string>([svc.fqn, svc.name]);
	for (const stub of stubs) {
		out.add(stub.fqn);
		out.add(lastSegment(stub.fqn));
	}
	return out;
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

function sortLocations(a: Location, b: Location): number {
	if (a.uri !== b.uri) return a.uri < b.uri ? -1 : 1;
	if (a.range.start.line !== b.range.start.line) return a.range.start.line - b.range.start.line;
	return a.range.start.character - b.range.start.character;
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

function describeNoLsps(
	svc: ProtoService,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`No language server is active for any of: ${STUB_LANG_LIST.join(", ")}.`,
		`Cannot resolve gRPC call sites of '${svc.fqn}' without at least one of jdtls / kotlin-lsp / clangd / tsserver running.`,
		``,
		`Stub classes the call-sites search would target:`,
		stubList,
		``,
		`Recipe (build the AOSP tree to populate the language servers' indices):`,
		recipe,
	].join("\n");
}

function describeTreeNotBuilt(
	svc: ProtoService,
	method: string,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`Resolved gRPC RPC ${svc.fqn}.${method}, but no client-side decl sites were found in the LSP workspace-symbol index.`,
		`This usually means the AOSP tree (or the proto codegen step) hasn't been built — generated client stubs aren't visible to jdtls / kotlin-lsp / clangd / tsserver yet.`,
		``,
		`Recipe (build the AOSP tree to populate the language servers' indices):`,
		recipe,
		``,
		`Stub classes searched as call-site containers:`,
		stubList,
	].join("\n");
}
