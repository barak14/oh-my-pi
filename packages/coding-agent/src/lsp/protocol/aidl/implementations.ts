/**
 * AIDL implementations runner.
 *
 * Resolves the target interface via the `.aidl` index, fans out
 * workspace-symbol queries on `lastSegment(stub.fqn)` against every
 * jdtls / clangd session that is active, then pivots each matched stub
 * via `textDocument/implementation` to find the concrete server-side
 * impl(s).
 *
 * Upgrades over the iolaus port:
 *   - D-A3-3: `method` filter narrows results to overrides of that
 *     specific method. We workspace-symbol-search the method name,
 *     filter the hits to those whose containerName is one of the
 *     generated stub containers (the method *declaration* sites on the
 *     stub classes), then `textDocument/implementation` from each
 *     method decl site to the concrete overrides.
 *   - D-A3-4: no-LSP / no-stubs fall-throughs emit the version-aware
 *     compdb recipe (same shape HIDL/gRPC ship).
 *   - D-A3-5: workspace-symbol matched stubs but `findImplementations`
 *     came back empty — surface the stub locations + a hint pointing
 *     the model at `IBinder::asInterface` callers / concrete-class
 *     registration sites.
 *
 * Note on `cpp-ndk`: the AIDL stub catalog tags the NDK-generated C++
 * variant as `cpp-ndk`, but there is no separate `cpp-ndk` LSP language
 * id — clangd handles both libbinder and NDK source. We fan out via
 * `cpp` only and let `classifyStubHits` differentiate the two via FQN
 * prefix (`aidl::` ⇒ NDK).
 */

import { getClientByLanguage, getClientByLanguages, sendRequest } from "../../client";
import type { Location, LocationLink, LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { compdbRecipeForVersion, detectAospVersion } from "../aosp-detect";
import { type AidlIndex, getAidlIndex, toAidlIndexView } from "./index-scanner";
import { parseAidlTarget } from "./parse-target";
import type { AidlInterface } from "./parser";
import { classifyStubHits, lastSegment, lookupByName } from "./resolver";
import { type StubLanguage, type StubName, stubNamesFor } from "./stub-names";

export interface AidlImplementationsInput {
	target: string;
	/** When provided, narrow results to overrides of this specific method (D-A3-3). */
	method?: string;
}

export interface AidlImplementationsContext {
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
	cpp: "cpp",
	"cpp-ndk": "cpp",
};

/** AIDL fan-out languages. `cpp-ndk` is served by clangd ⇒ collapse to `cpp`. */
const STUB_LANG_LIST: ReadonlyArray<string> = ["java", "cpp"];

export async function runAidlImplementations(
	input: AidlImplementationsInput,
	ctx: AidlImplementationsContext,
): Promise<string> {
	const parsed = parseAidlTarget(input.target);
	if ("error" in parsed) return `aidl: ${parsed.error}`;

	const index = await getAidlIndex(ctx.cwd, ctx.signal);
	const view = toAidlIndexView(index);
	const lookup = lookupByName(view, parsed.fqn);
	if (!lookup) return describeLookupFailure(input.target, index);
	if ("ambiguous" in lookup) return describeAmbiguousInterface(lookup.ambiguous);
	if (lookup.decl.kind !== "interface") {
		return `'${lookup.decl.fqn}' is a parcelable, not an interface — parcelables don't have implementations in the binder sense.`;
	}

	const iface = lookup.decl;
	const method = input.method?.trim();
	if (method && !iface.methods.some(m => m.name === method)) {
		const list = iface.methods.map(m => m.name).join(", ") || "(none)";
		return `Method '${method}' is not declared on ${iface.fqn}. Known methods: ${list}.`;
	}
	const stubs = stubNamesFor(iface);

	const clients = getClientByLanguages(STUB_LANG_LIST);
	if (clients.length === 0) {
		return describeNoLsps(iface, stubs, await detectAospVersion(ctx.cwd));
	}

	const allHits = await collectStubHits(clients, stubs, ctx.signal);
	const classified = classifyStubHits(allHits, stubs);
	if (classified.matched.size === 0) {
		return describeTreeNotBuilt(iface, stubs, await detectAospVersion(ctx.cwd));
	}

	const matchedStubCount = classified.matched.size;

	let impls: ImplementationHit[];
	if (method) {
		// D-A3-3: search the method name; keep hits whose container is one of
		// the generated stub classes; pivot each via textDocument/implementation.
		const acceptable = buildAcceptableContainers(iface, stubs);
		impls = await collectMethodImplementations(clients, classified.matched, method, acceptable, ctx.signal);
	} else {
		impls = await collectClassImplementations(clients, classified.matched, ctx.signal);
	}

	const seen = new Set<string>();
	const deduped: ImplementationHit[] = [];
	for (const hit of impls) {
		const key = `${hit.file}:${hit.line}:${hit.col}`;
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(hit);
	}
	deduped.sort(sortImpls);

	// D-A3-5: matched stubs but no concrete impls.
	if (deduped.length === 0) {
		const branch = method
			? `Found AIDL stub class(es) for '${iface.fqn}' but no overrides of '${method}' via \`textDocument/implementation\`.`
			: `Found AIDL stub class(es) for '${iface.fqn}' but no concrete impls via \`textDocument/implementation\`.`;
		return [
			branch,
			`  matched stubs: ${matchedStubCount}`,
			`Stubs found (run \`lsp implementation\` at any of these to dig deeper):`,
			...stubLocationLines(classified.matched),
			``,
			`Hint: AIDL impls register concrete classes via \`IBinder::asInterface\` callers or service-manager registration`,
			`(e.g. \`addService(...)\`, \`ServiceManager.addService(...)\`). Search the workspace for those call sites.`,
		].join("\n");
	}

	const headerSuffix = method ? `.${method}` : "";
	const lines: string[] = [
		`implementations of \`${iface.fqn}${headerSuffix}\` — ${deduped.length} hit(s) via ${matchedStubCount} stub class(es)`,
	];
	for (const hit of deduped) {
		lines.push(`  ${hit.file}:${hit.line}:${hit.col}  via ${hit.stub.kind}/${hit.stub.language}`);
	}
	return lines.join("\n");
}

function buildAcceptableContainers(iface: AidlInterface, stubs: ReadonlyArray<StubName>): Set<string> {
	const out = new Set<string>([iface.fqn, iface.name]);
	for (const stub of stubs) {
		out.add(stub.fqn);
		out.add(lastSegment(stub.fqn));
	}
	return out;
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

async function collectClassImplementations(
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

async function collectMethodImplementations(
	clients: ReadonlyArray<LspClient>,
	matched: ReadonlyMap<StubName, SymbolInformation[]>,
	method: string,
	acceptableContainers: ReadonlySet<string>,
	signal: AbortSignal | undefined,
): Promise<ImplementationHit[]> {
	// Map<containerFqn-or-shortname, stub> for attribution.
	const containerToStub = new Map<string, StubName>();
	for (const stub of matched.keys()) {
		containerToStub.set(stub.fqn, stub);
		containerToStub.set(lastSegment(stub.fqn), stub);
	}

	const out: ImplementationHit[] = [];
	const tasks: Promise<void>[] = [];
	await Promise.all(
		clients.map(async client => {
			const hits = await safeWorkspaceSymbol(client, method, signal);
			for (const hit of hits) {
				if (hit.name !== method) continue;
				const container = hit.containerName ?? "";
				if (!acceptableContainers.has(container)) continue;
				const stub = containerToStub.get(container);
				if (!stub) continue;
				tasks.push(
					(async () => {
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
		}),
	);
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
	iface: AidlInterface,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`No language server is active for any of: ${STUB_LANG_LIST.join(", ")}.`,
		`Cannot resolve AIDL implementations of '${iface.fqn}' without at least one of jdtls / clangd running.`,
		``,
		`Stub classes the implementations search would target:`,
		stubList,
		``,
		`Recipe (build the AOSP tree to populate clangd's compile_commands.json + Java stubs):`,
		recipe,
	].join("\n");
}

function describeTreeNotBuilt(
	iface: AidlInterface,
	stubs: ReadonlyArray<StubName>,
	version: Awaited<ReturnType<typeof detectAospVersion>>,
): string {
	const recipe = compdbRecipeForVersion(version);
	const stubList = stubs.map(s => `  - ${s.fqn}  (${s.language}/${s.kind})`).join("\n");
	return [
		`Resolved AIDL interface ${iface.fqn}, but none of its generated stub classes were found in the LSP index.`,
		`This usually means the AOSP tree (or the AIDL codegen step) hasn't been built — jdtls / clangd can't see the generated Java / C++ stubs yet.`,
		``,
		`Recipe (build the AOSP tree to populate the language servers' indices):`,
		recipe,
		``,
		`Stub classes searched:`,
		stubList,
	].join("\n");
}

function describeLookupFailure(target: string, index: AidlIndex): string {
	if (index.stats.filesScanned === 0) {
		return `No AIDL interface or parcelable named '${target}' — the AIDL index is empty (no .aidl files found in this workspace).`;
	}
	return `No AIDL interface or parcelable named '${target}' in the workspace index (${index.stats.filesScanned} file(s) scanned, ${index.stats.interfaces} interface(s)).`;
}

function describeAmbiguousInterface(
	matches: ReadonlyArray<{ file: { path?: string }; decl: { fqn: string } }>,
): string {
	const lines: string[] = [`Ambiguous AIDL name — ${matches.length} matching declaration(s):`];
	for (const m of matches) {
		lines.push(`  - ${m.decl.fqn}  (${m.file.path ?? "?"})`);
	}
	lines.push(`Re-query with the fully-qualified name to disambiguate.`);
	return lines.join("\n");
}
