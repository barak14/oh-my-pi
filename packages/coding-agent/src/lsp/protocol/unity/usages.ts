import * as path from "node:path";
import { getClientByLanguages, sendRequest } from "../../client";
import {
	exhaustiveAll,
	exhaustivePartial,
	formatSignalTrailer,
	provenanceGrep,
	provenanceIndex,
	provenanceLsp,
} from "../../signals";
import type { Location, LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { isUnityEngineMessage } from "./messages";
import type { UnityComponentDocument, UnityIndex, UnityPersistentCall } from "./types";

export interface UnityUsagesInput {
	target: string;
	method?: string;
}

export interface UnityUsagesContext {
	cwd: string;
	signal?: AbortSignal;
}

interface ParsedUsageTarget {
	className?: string;
	methodName: string;
}

interface LspReferenceResult {
	locations: Location[];
	partialReason?: string;
	declarationSites: number;
}

interface ResolvedPersistentCall {
	call: UnityPersistentCall;
	receiver?: string;
}

function parseTarget(input: UnityUsagesInput): ParsedUsageTarget | null {
	const target = input.target.trim();
	const explicitMethod = input.method?.trim();
	if (explicitMethod) return { className: target || undefined, methodName: explicitMethod };
	const dot = target.lastIndexOf(".");
	if (dot > 0 && dot < target.length - 1) {
		return { className: target.slice(0, dot), methodName: target.slice(dot + 1) };
	}
	return target ? { methodName: target } : null;
}

function receiverMatches(receiver: string, requestedClass: string): boolean {
	const receiverShort = receiver.slice(receiver.lastIndexOf(".") + 1);
	const requestedShort = requestedClass.slice(requestedClass.lastIndexOf(".") + 1);
	return receiver === requestedClass || receiverShort === requestedShort;
}

function receiverFromComponent(component: UnityComponentDocument, index: UnityIndex): string | undefined {
	if (!component.scriptGuid) return undefined;
	const script = index.guidToScript.get(component.scriptGuid);
	return script ? path.basename(script, ".cs") : undefined;
}

function resolvePersistentCall(call: UnityPersistentCall, index: UnityIndex): ResolvedPersistentCall {
	if (call.targetAssemblyTypeName) {
		const receiver = call.targetAssemblyTypeName.split(",", 1)[0]?.trim();
		return receiver ? { call, receiver } : { call };
	}
	const target = index.components.find(
		component => component.file === call.file && component.fileId === call.targetFileId,
	);
	const receiver = target ? receiverFromComponent(target, index) : undefined;
	return receiver ? { call, receiver } : { call };
}

async function safeWorkspaceSymbols(
	client: LspClient,
	query: string,
	signal: AbortSignal | undefined,
): Promise<{ hits: SymbolInformation[]; failed: boolean }> {
	try {
		const result = (await sendRequest(client, "workspace/symbol", { query }, signal)) as SymbolInformation[] | null;
		return { hits: result ?? [], failed: false };
	} catch {
		return { hits: [], failed: true };
	}
}

async function safeReferences(
	client: LspClient,
	hit: SymbolInformation,
	signal: AbortSignal | undefined,
): Promise<{ locations: Location[]; failed: boolean }> {
	try {
		const result = (await sendRequest(
			client,
			"textDocument/references",
			{
				textDocument: { uri: hit.location.uri },
				position: hit.location.range.start,
				context: { includeDeclaration: false },
			},
			signal,
		)) as Location[] | null;
		return { locations: result ?? [], failed: false };
	} catch {
		return { locations: [], failed: true };
	}
}

async function collectLspReferences(target: ParsedUsageTarget, ctx: UnityUsagesContext): Promise<LspReferenceResult> {
	const clients = getClientByLanguages(["csharp"]);
	if (clients.length === 0) {
		return { locations: [], declarationSites: 0, partialReason: "no live C# language server" };
	}
	const declarations: Array<{ client: LspClient; hit: SymbolInformation }> = [];
	let failed = false;
	await Promise.all(
		clients.map(async client => {
			const result = await safeWorkspaceSymbols(client, target.methodName, ctx.signal);
			failed ||= result.failed;
			for (const hit of result.hits) {
				if (hit.name !== target.methodName) continue;
				if (target.className && (!hit.containerName || !receiverMatches(hit.containerName, target.className)))
					continue;
				declarations.push({ client, hit });
			}
		}),
	);
	const locations: Location[] = [];
	await Promise.all(
		declarations.map(async declaration => {
			const result = await safeReferences(declaration.client, declaration.hit, ctx.signal);
			failed ||= result.failed;
			locations.push(...result.locations);
		}),
	);
	const unique = new Map<string, Location>();
	for (const location of locations) {
		const key = `${location.uri}:${location.range.start.line}:${location.range.start.character}`;
		unique.set(key, location);
	}
	const deduped = [...unique.values()].sort((a, b) => {
		if (a.uri !== b.uri) return a.uri.localeCompare(b.uri);
		return a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character;
	});
	return {
		locations: deduped,
		declarationSites: declarations.length,
		partialReason: failed ? "one or more C# LSP requests failed" : undefined,
	};
}

function relativeLocation(cwd: string, location: Location): string {
	const absolute = uriToFile(location.uri);
	const relative = path.relative(cwd, absolute);
	const file = relative.startsWith("..") ? absolute : relative.split(path.sep).join("/");
	return `${file}:${location.range.start.line + 1}:${location.range.start.character + 1}`;
}

function appendSectionSignals(lines: string[], kind: "lsp" | "index" | "grep", partialReason?: string): void {
	const provenance =
		kind === "lsp" ? provenanceLsp(Boolean(partialReason)) : kind === "grep" ? provenanceGrep() : provenanceIndex();
	const exhaustiveness = partialReason ? exhaustivePartial(partialReason) : exhaustiveAll();
	lines.push(formatSignalTrailer({ provenance, exhaustiveness }).trimStart());
}

export async function runUnityUsages(
	input: UnityUsagesInput,
	ctx: UnityUsagesContext,
	index: UnityIndex,
): Promise<string> {
	const target = parseTarget(input);
	if (!target) return "unity usages: a method target is required.";
	const targetLabel = target.className ? `${target.className}.${target.methodName}` : target.methodName;
	const engineMessage = isUnityEngineMessage(target.methodName);
	const lines: string[] = [];
	if (engineMessage) {
		lines.push(
			`Unity engine-message flag: name matches a Unity message; invoked by the engine; zero code references is expected.`,
			"",
		);
	}
	lines.push(`Unity usages: ${targetLabel}`);

	const lsp = await collectLspReferences(target, ctx);
	lines.push(
		"",
		`1. LSP references — ${lsp.locations.length} location(s) via ${lsp.declarationSites} declaration site(s)`,
	);
	if (lsp.locations.length === 0) lines.push("  (none)");
	for (const location of lsp.locations) lines.push(`  ${relativeLocation(ctx.cwd, location)}`);
	appendSectionSignals(lines, "lsp", lsp.partialReason);

	const eventCalls = index.persistentCalls
		.filter(call => call.methodName === target.methodName)
		.map(call => resolvePersistentCall(call, index))
		.filter(site => !target.className || !site.receiver || receiverMatches(site.receiver, target.className));
	lines.push("", `2. UnityEvent wiring — ${eventCalls.length} persistent call(s)`);
	if (eventCalls.length === 0) lines.push("  (none)");
	for (const site of eventCalls) {
		lines.push(
			`  ${site.call.file}:${site.call.line}  receiver: ${site.receiver ?? "unresolved"}  target fileID: ${site.call.targetFileId}`,
		);
	}
	appendSectionSignals(lines, "index");

	const animationEvents = index.animationEvents.filter(event => event.functionName === target.methodName);
	lines.push(
		"",
		`3. Animation events — ${animationEvents.length} name-only match(es); receiver cannot be filtered statically`,
	);
	if (animationEvents.length === 0) lines.push("  (none)");
	for (const event of animationEvents) lines.push(`  ${event.file}:${event.line}  name-only`);
	appendSectionSignals(lines, "index");

	const dispatchSites = index.stringDispatchByMethod.get(target.methodName) ?? [];
	lines.push("", `4. String dispatch — ${dispatchSites.length} site(s)`);
	if (dispatchSites.length === 0) lines.push("  (none)");
	for (const site of dispatchSites)
		lines.push(`  ${site.file}:${site.line}  ${site.dispatcher}("${site.methodName}")`);
	appendSectionSignals(lines, "grep");

	lines.push("", "5. Engine-message flag");
	lines.push(
		engineMessage
			? "  name matches a Unity message; invoked by the engine; zero code references is expected."
			: "  name does not match the Unity engine-message table.",
	);
	appendSectionSignals(lines, "index");

	if (index.diagnostics.length > 0) {
		lines.push("", `Index diagnostics (${index.diagnostics.length}):`);
		for (const diagnostic of index.diagnostics) {
			const location = diagnostic.line === undefined ? diagnostic.file : `${diagnostic.file}:${diagnostic.line}`;
			lines.push(`  - ${location}: ${diagnostic.message}`);
		}
	}
	return lines.join("\n");
}
