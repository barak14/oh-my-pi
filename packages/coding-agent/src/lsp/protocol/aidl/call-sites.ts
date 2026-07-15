/**
 * AIDL call-sites runner.
 *
 * Resolves the target interface via the `.aidl` index, runs a
 * workspace-symbol search for the binder method name across active
 * jdtls / clangd sessions, filters hits to those whose `containerName`
 * matches one of the generated stub containers (the method
 * declarations on the stub classes), then pivots each declaration
 * site via `textDocument/references` to find every client-side caller.
 *
 * Dedupes by `uri:line`. No-LSPs / no-decl-sites paths surface the
 * version-aware AOSP compdb recipe (D-A3-4).
 */

import { getClientByLanguages, sendRequest } from "../../client";
import type { Location, LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { compdbRecipeForVersion, detectAospVersion } from "../aosp-detect";
import { type AidlIndex, getAidlIndex, toAidlIndexView } from "./index-scanner";
import { parseAidlTarget } from "./parse-target";
import type { AidlInterface } from "./parser";
import { lastSegment, lookupByName } from "./resolver";
import { type StubName, stubNamesFor } from "./stub-names";

export interface AidlCallSitesInput {
	target: string;
	method: string;
}

export interface AidlCallSitesContext {
	cwd: string;
	signal?: AbortSignal;
}

const STUB_LANG_LIST: ReadonlyArray<string> = ["java", "cpp"];

export async function runAidlCallSites(input: AidlCallSitesInput, ctx: AidlCallSitesContext): Promise<string> {
	const parsed = parseAidlTarget(input.target);
	if ("error" in parsed) return `aidl: ${parsed.error}`;
	if (!input.method || input.method.trim().length === 0) {
		return `aidl: 'method' is required for callSites (the binder method name on '${parsed.fqn}').`;
	}

	const index = await getAidlIndex(ctx.cwd, ctx.signal);
	const view = toAidlIndexView(index);
	const lookup = lookupByName(view, parsed.fqn);
	if (!lookup) return describeLookupFailure(input.target, index);
	if ("ambiguous" in lookup) return describeAmbiguous(lookup.ambiguous);
	if (lookup.decl.kind !== "interface") {
		return `'${lookup.decl.fqn}' is a parcelable, not an interface — call-sites only applies to interfaces.`;
	}

	const iface = lookup.decl;
	const method = input.method.trim();
	const known = iface.methods.some(m => m.name === method);
	if (!known) {
		const list = iface.methods.map(m => m.name).join(", ") || "(none)";
		return `Method '${method}' is not declared on ${iface.fqn}. Known methods: ${list}.`;
	}

	const stubs = stubNamesFor(iface);
	const acceptableContainers = buildAcceptableContainers(iface, stubs);

	const clients = getClientByLanguages(STUB_LANG_LIST);
	if (clients.length === 0) {
		return describeNoLsps(iface, method, stubs, await detectAospVersion(ctx.cwd));
	}

	const allHits: Array<{ client: LspClient; hit: SymbolInformation }> = [];
	await Promise.all(
		clients.map(async client => {
			const hits = await safeWorkspaceSymbol(client, method, ctx.signal);
			for (const hit of hits) allHits.push({ client, hit });
		}),
	);

	const declSites = allHits.filter(({ hit }) => {
		if (hit.name !== method) return false;
		if (hit.containerName && acceptableContainers.has(hit.containerName)) return true;
		return false;
	});

	if (declSites.length === 0) {
		return describeTreeNotBuilt(iface, method, stubs, await detectAospVersion(ctx.cwd));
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

	const header = `call sites of \`${iface.fqn}.${method}\` — ${unique.length} location(s) across ${declSites.length} decl site(s)`;
	const body = unique.map(
		loc => `  ${uriToFile(loc.uri)}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`,
	);
	return [header, ...body].join("\n");
}

function buildAcceptableContainers(iface: AidlInterface, stubs: ReadonlyArray<StubName>): Set<string> {
	const out = new Set<string>([iface.fqn, iface.name]);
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

function describeLookupFailure(target: string, index: AidlIndex): string {
	if (index.stats.filesScanned === 0) {
		return `No AIDL interface or parcelable named '${target}' — the AIDL index is empty (no .aidl files found in this workspace).`;
	}
	return `No AIDL interface or parcelable named '${target}' in the workspace index (${index.stats.filesScanned} file(s) scanned, ${index.stats.interfaces} interface(s)).`;
}

function describeAmbiguous(matches: ReadonlyArray<{ file: { path?: string }; decl: { fqn: string } }>): string {
	const lines: string[] = [`Ambiguous AIDL name — ${matches.length} matching declaration(s):`];
	for (const m of matches) lines.push(`  - ${m.decl.fqn}  (${m.file.path ?? "?"})`);
	lines.push(`Re-query with the fully-qualified name to disambiguate.`);
	return lines.join("\n");
}

function describeNoLsps(
	iface: AidlInterface,
	method: string,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`No language server is active for any of: ${STUB_LANG_LIST.join(", ")}.`,
		`Cannot resolve AIDL call sites of '${iface.fqn}.${method}' without at least one of jdtls / clangd running.`,
		``,
		`Stub classes the call-sites search would target:`,
		stubList,
		``,
		`Recipe (build the AOSP tree to populate the language servers' indices):`,
		recipe,
	].join("\n");
}

function describeTreeNotBuilt(
	iface: AidlInterface,
	method: string,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`Resolved AIDL method ${iface.fqn}.${method}, but no client-side decl sites were found in the LSP workspace-symbol index.`,
		`This usually means the AOSP tree (or the AIDL codegen step) hasn't been built — generated client stubs aren't visible to jdtls / clangd yet.`,
		``,
		`Recipe (build the AOSP tree to populate the language servers' indices):`,
		recipe,
		``,
		`Stub classes searched as call-site containers:`,
		stubList,
	].join("\n");
}
