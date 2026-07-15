import * as path from "node:path";
import { getClientByLanguages, sendRequest } from "../../client";
import type { LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import type { UnityIndex, UnityIndexDiagnostic } from "./types";

export interface UnityScriptInput {
	target: string;
}

export interface UnityScriptContext {
	cwd: string;
	signal?: AbortSignal;
}

interface ScriptResolution {
	path?: string;
	guid?: string;
	ambiguity?: string[];
	lspFallback?: string;
}

function normalizeRelative(cwd: string, value: string): string {
	const absolute = path.isAbsolute(value) ? value : path.join(cwd, value);
	return path.relative(cwd, absolute).split(path.sep).join("/").replace(/^\.\//, "");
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

async function resolveScript(
	input: UnityScriptInput,
	index: UnityIndex,
	ctx: UnityScriptContext,
): Promise<ScriptResolution> {
	const target = input.target.trim();
	const looksLikePath = target.endsWith(".cs") || target.includes("/") || target.includes("\\");
	if (looksLikePath) {
		const scriptPath = normalizeRelative(ctx.cwd, target);
		const guid = index.scriptToGuid.get(scriptPath);
		return guid
			? { path: scriptPath, guid }
			: { lspFallback: `No Unity script GUID found for path '${scriptPath}'.` };
	}

	const shortTarget = target.slice(target.lastIndexOf(".") + 1);
	const basenameMatches: string[] = [];
	for (const scriptPath of index.scriptToGuid.keys()) {
		if (path.basename(scriptPath, ".cs") === shortTarget) basenameMatches.push(scriptPath);
	}
	basenameMatches.sort();
	if (basenameMatches.length === 1) {
		const scriptPath = basenameMatches[0];
		const guid = scriptPath ? index.scriptToGuid.get(scriptPath) : undefined;
		if (scriptPath && guid) return { path: scriptPath, guid };
	}
	const namespacedTarget = target.includes(".");
	if (basenameMatches.length > 1 && !namespacedTarget) return { ambiguity: basenameMatches };

	const clients = getClientByLanguages(["csharp"]);
	if (clients.length === 0)
		return basenameMatches.length > 1
			? { ambiguity: basenameMatches }
			: { lspFallback: "LSP fallback unavailable: no live C# language server." };
	let failed = false;
	const candidates = new Set<string>();
	await Promise.all(
		clients.map(async client => {
			const result = await safeWorkspaceSymbols(client, shortTarget, ctx.signal);
			failed ||= result.failed;
			for (const hit of result.hits) {
				if (hit.name !== shortTarget && hit.name !== target && !hit.name.endsWith(`.${shortTarget}`)) continue;
				if (namespacedTarget) {
					const qualifiedName = hit.containerName ? `${hit.containerName}.${hit.name}` : hit.name;
					if (qualifiedName !== target && hit.name !== target) continue;
				}
				const scriptPath = normalizeRelative(ctx.cwd, uriToFile(hit.location.uri));
				if (index.scriptToGuid.has(scriptPath)) candidates.add(scriptPath);
			}
		}),
	);
	const matches = [...candidates].sort();
	if (matches.length === 1) {
		const scriptPath = matches[0];
		const guid = scriptPath ? index.scriptToGuid.get(scriptPath) : undefined;
		if (scriptPath && guid) return { path: scriptPath, guid };
	}
	if (matches.length > 1) return { ambiguity: matches };
	return {
		lspFallback: failed
			? `No Unity script named '${target}' was resolved; the C# workspace/symbol fallback was partial because a server request failed.`
			: `No Unity script named '${target}' was found by filename convention or C# workspace/symbol fallback.`,
	};
}

function appendDiagnostics(lines: string[], diagnostics: ReadonlyArray<UnityIndexDiagnostic>): void {
	if (diagnostics.length === 0) return;
	lines.push("", `Index diagnostics (${diagnostics.length}):`);
	for (const diagnostic of diagnostics) {
		const location = diagnostic.line === undefined ? diagnostic.file : `${diagnostic.file}:${diagnostic.line}`;
		lines.push(`  - ${location}: ${diagnostic.message}`);
	}
}

export async function runUnityScript(
	input: UnityScriptInput,
	ctx: UnityScriptContext,
	index: UnityIndex,
): Promise<string> {
	const resolution = await resolveScript(input, index, ctx);
	if (resolution.ambiguity) {
		const lines = [`Ambiguous Unity script '${input.target}' — ${resolution.ambiguity.length} matching paths:`];
		for (const candidate of resolution.ambiguity) lines.push(`  - ${candidate}`);
		appendDiagnostics(lines, index.diagnostics);
		return lines.join("\n");
	}
	if (!resolution.path || !resolution.guid) {
		const lines = [resolution.lspFallback ?? `No Unity script named '${input.target}' was found.`];
		appendDiagnostics(lines, index.diagnostics);
		return lines.join("\n");
	}

	const attachSites = index.components.filter(component => component.scriptGuid === resolution.guid);
	const counts = new Map<string, number>();
	for (const site of attachSites) counts.set(site.file, (counts.get(site.file) ?? 0) + 1);
	const lines: string[] = [
		`Unity script: ${resolution.path}`,
		`  guid: ${resolution.guid}`,
		`Attach sites: ${attachSites.length} component instance(s) across ${counts.size} asset file(s)`,
	];
	if (attachSites.length === 0) lines.push("  (none)");
	for (const [file, count] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
		lines.push(`  ${file} — ${count} instance(s)`);
		for (const site of attachSites.filter(candidate => candidate.file === file)) {
			const fields = site.serializedFields.length > 0 ? site.serializedFields.join(", ") : "(none observed)";
			lines.push(`    ${site.file}:${site.scriptLine ?? site.line}  serialized fields: ${fields}`);
		}
	}
	appendDiagnostics(lines, index.diagnostics);
	return lines.join("\n");
}
