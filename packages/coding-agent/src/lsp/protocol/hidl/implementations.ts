/**
 * HIDL implementations runner.
 *
 * For each generated stub class (`I<X>`, `IHw<X>`, `BnHw<X>`, `BpHw<X>`,
 * `Bs<X>`):
 *
 *   1. Ask every clangd session for workspace symbols matching the
 *      stub name. Filter to exact-name hits — workspace-symbol is
 *      fuzzy and the bare interface name (`IComposer`) would otherwise
 *      pull in unrelated symbols.
 *
 *   2. For each filtered hit, send `textDocument/implementation` to the
 *      same client to walk from the stub declaration to the concrete
 *      C++ implementation classes.
 *
 *   3. Dedupe across stubs by URI + start position; report each impl
 *      with the stub it came from for traceability.
 *
 * No clangd configured? We surface that explicitly so the model knows
 * the AOSP tree must be built and clangd configured for the C++ side
 * to be findable. No fallback text scan exists for HIDL — concrete
 * impls don't share a structural marker the way `JNINativeMethod`
 * tables do.
 */

import { getClientByLanguage, sendRequest } from "../../client";
import type { Location, LocationLink, LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { compdbRecipeForVersion, detectAospVersion } from "../aosp-detect";
import { parseHidlTarget } from "./parse-target";
import { stubNamesFor } from "./stub-names";

export interface HidlImplementationsInput {
	target: string;
}

export interface HidlImplementationsContext {
	cwd: string;
	signal?: AbortSignal;
}

interface StubHit {
	client: LspClient;
	stub: string;
	location: Location;
}

interface ImplementationHit {
	stub: string;
	file: string;
	line: number;
	col: number;
}

export async function runHidlImplementations(
	input: HidlImplementationsInput,
	ctx: HidlImplementationsContext,
): Promise<string> {
	const parsed = parseHidlTarget(input.target);
	if ("error" in parsed) return `hidl: ${parsed.error}`;

	const stubNames = stubNamesFor(parsed.shortName);

	const clients = getClientByLanguage("cpp");
	if (clients.length === 0) {
		const recipe = compdbRecipeForVersion(await detectAospVersion(ctx.cwd));
		return [
			`No C++ language server is active for HIDL implementations of '${input.target}'.`,
			`  expected stubs: ${stubNames.join(", ")}`,
			`HIDL stubs (\`BnHw<X>\`, \`BpHw<X>\`, \`IHw<X>\`, \`Bs<X>\`) live in generated C++ — clangd needs to be running with`,
			`a compile_commands.json that covers the AOSP build out-dir. To generate one for this tree:`,
			``,
			recipe,
		].join("\n");
	}

	// (1) Collect exact-match workspace symbols for each stub from each clangd client.
	const stubHits = await collectStubHits(clients, stubNames, ctx.signal);
	if (stubHits.length === 0) {
		return [
			`No HIDL stub classes found in the C++ workspace symbol index for '${parsed.shortName}'.`,
			`  searched stub names: ${stubNames.join(", ")}`,
			`If the AOSP tree hasn't been built, generated stubs aren't on disk yet. Run \`m\` to populate clangd's index;`,
			`if you've built but clangd is still missing them, \`reload\` the LSP and retry.`,
		].join("\n");
	}

	// (2) Pivot each stub hit to concrete implementations via textDocument/implementation.
	const impls = await collectImplementations(stubHits, ctx.signal);

	// (3) Dedupe by URI + start; format with stub-name attribution.
	const seen = new Set<string>();
	const dedupedImpls: ImplementationHit[] = [];
	for (const hit of impls) {
		const key = `${hit.file}:${hit.line}:${hit.col}`;
		if (seen.has(key)) continue;
		seen.add(key);
		dedupedImpls.push(hit);
	}

	const stubSummary = stubHits
		.map(h => h.stub)
		.filter((v, i, a) => a.indexOf(v) === i)
		.sort()
		.join(", ");

	if (dedupedImpls.length === 0) {
		// Stubs found but no concrete impls — common if the search session
		// has indexed declarations but not the concrete implementor crate.
		const stubLines: string[] = [
			`Found HIDL stubs for '${parsed.shortName}' but no concrete C++ implementations via \`textDocument/implementation\`.`,
			`  stub hits: ${stubHits.length} (${stubSummary})`,
			`Stubs (run \`lsp implementation\` at any of these to dig deeper):`,
		];
		for (const hit of stubHits) {
			const file = uriToFile(hit.location.uri);
			stubLines.push(
				`  ${file}:${hit.location.range.start.line + 1}:${hit.location.range.start.character + 1}  ${hit.stub}`,
			);
		}
		return stubLines.join("\n");
	}

	dedupedImpls.sort(sortImpls);
	const header = `implementations of HIDL '${parsed.shortName}' — ${dedupedImpls.length} hit(s) via ${stubHits.length} stub(s) (${stubSummary})`;
	const lines: string[] = [header];
	for (const hit of dedupedImpls) {
		lines.push(`  ${hit.file}:${hit.line}:${hit.col}  via ${hit.stub}`);
	}
	return lines.join("\n");
}

async function collectStubHits(
	clients: LspClient[],
	stubNames: readonly string[],
	signal: AbortSignal | undefined,
): Promise<StubHit[]> {
	const out: StubHit[] = [];
	await Promise.all(
		clients.map(async client => {
			await Promise.all(
				stubNames.map(async stub => {
					const hits = await safeWorkspaceSymbol(client, stub, signal);
					for (const hit of hits) {
						// Workspace symbol is fuzzy by default — keep exact matches only.
						if (hit.name === stub) {
							out.push({ client, stub, location: hit.location });
						}
					}
				}),
			);
		}),
	);
	return out;
}

async function collectImplementations(
	stubHits: readonly StubHit[],
	signal: AbortSignal | undefined,
): Promise<ImplementationHit[]> {
	const out: ImplementationHit[] = [];
	await Promise.all(
		stubHits.map(async hit => {
			const locations = await safeImplementation(hit.client, hit.location, signal);
			for (const loc of locations) {
				const file = uriToFile(loc.uri);
				out.push({
					stub: hit.stub,
					file,
					line: loc.range.start.line + 1,
					col: loc.range.start.character + 1,
				});
			}
		}),
	);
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
