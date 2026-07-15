import * as path from "node:path";
import {
	advertisesHierarchyProvider,
	type HierarchyTarget,
	type HierarchyTargetOptions,
	hierarchyServerName,
	resolveHierarchyTarget,
} from "./call-hierarchy";
import { getAllLspClients, sendRequest } from "./client";
import {
	type ExhaustivenessKind,
	exhaustiveAll,
	exhaustivePartial,
	formatSignalTrailer,
	type Provenance,
	provenanceLsp,
	provenanceUnknown,
	SIGNALS_SCHEMA_VERSION,
	type StructuredLspResult,
} from "./signals";
import type {
	LspClient,
	TypeHierarchyItem,
	TypeHierarchyPrepareParams,
	TypeHierarchySubtypesParams,
	TypeHierarchySupertypesParams,
} from "./types";
import { uriToFile } from "./utils";

export type TypeHierarchyDirection = "super" | "sub" | "both";

export interface TypeHierarchyNode {
	name: string;
	file: string;
	line: number;
	children: TypeHierarchyNode[];
}

export interface TypeHierarchyRoot extends Omit<TypeHierarchyNode, "children"> {
	supertypes: TypeHierarchyNode[];
	subtypes: TypeHierarchyNode[];
}

export interface TypeHierarchyResult extends StructuredLspResult {
	action: "type_hierarchy";
	symbol: string;
	direction: TypeHierarchyDirection;
	depth: number;
	roots: TypeHierarchyRoot[];
	error?: string;
}

export interface TypeHierarchyOptions extends HierarchyTargetOptions {
	direction?: TypeHierarchyDirection;
	depth?: number;
}

const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 5;
const PER_REQUEST_TIMEOUT_MS = 8_000;

interface PendingNode {
	item: TypeHierarchyItem;
	node: TypeHierarchyNode;
	level: number;
}

interface TypeWalkOutcome {
	nodes: TypeHierarchyNode[];
	failedRequests: number;
}

export async function runTypeHierarchy(options: TypeHierarchyOptions): Promise<TypeHierarchyResult> {
	const depth = Math.min(MAX_DEPTH, Math.max(1, Math.trunc(options.depth ?? DEFAULT_DEPTH)));
	const direction = options.direction ?? "both";
	const rawName = options.symbol ?? options.file ?? "(unknown)";
	const target = await resolveHierarchyTarget(options);
	if (!target) return errorResult(rawName, direction, depth, "symbol not found or no active LSP");

	if (!advertisesHierarchyProvider(target.client, "type")) {
		const supporters = activeTypeHierarchySupporters();
		const supporterText = supporters.length > 0 ? supporters.join(", ") : "none";
		return errorResult(
			target.name,
			direction,
			depth,
			`server "${hierarchyServerName(target.client)}" does not advertise typeHierarchyProvider. Active servers supporting typeHierarchy: ${supporterText}`,
		);
	}

	return runPreparedHierarchy(target, direction, depth, options.cwd, options.signal);
}

export function formatTypeHierarchyResult(result: TypeHierarchyResult): string {
	if (result.error && result.roots.length === 0) {
		return `Error: ${result.error}${formatSignalTrailer(result)}`;
	}

	const lines = [`Type hierarchy for ${result.symbol} (direction=${result.direction}, depth=${result.depth})`];
	if (result.roots.length === 0) {
		lines.push("  no hierarchy items found");
	}
	for (const root of result.roots) {
		lines.push(`${root.name} — ${root.file}:${root.line}`);
		if (result.direction === "super" || result.direction === "both") {
			lines.push("  supertypes:");
			appendTree(lines, root.supertypes, 2);
		}
		if (result.direction === "sub" || result.direction === "both") {
			lines.push("  subtypes:");
			appendTree(lines, root.subtypes, 2);
		}
	}
	if (result.error) lines.push(`Error: partial hierarchy: ${result.error}`);
	return `${lines.join("\n")}${formatSignalTrailer(result)}`;
}

async function runPreparedHierarchy(
	target: HierarchyTarget,
	direction: TypeHierarchyDirection,
	depth: number,
	cwd: string,
	signal?: AbortSignal,
): Promise<TypeHierarchyResult> {
	let prepared: TypeHierarchyItem[];
	try {
		const params: TypeHierarchyPrepareParams = {
			textDocument: { uri: target.uri },
			position: target.position,
		};
		prepared =
			((await sendTypeHierarchyRequest(target.client, "textDocument/prepareTypeHierarchy", params, signal)) as
				| TypeHierarchyItem[]
				| null) ?? [];
	} catch (error) {
		return errorResult(
			target.name,
			direction,
			depth,
			`prepareTypeHierarchy failed on server "${hierarchyServerName(target.client)}": ${errorMessage(error)}`,
		);
	}

	let failedRequests = 0;
	const roots: TypeHierarchyRoot[] = [];
	for (const item of prepared) {
		const [superOutcome, subOutcome] = await Promise.all([
			direction === "super" || direction === "both"
				? walkTypeHierarchy(target.client, item, "super", depth, cwd, signal)
				: Promise.resolve({ nodes: [], failedRequests: 0 }),
			direction === "sub" || direction === "both"
				? walkTypeHierarchy(target.client, item, "sub", depth, cwd, signal)
				: Promise.resolve({ nodes: [], failedRequests: 0 }),
		]);
		failedRequests += superOutcome.failedRequests + subOutcome.failedRequests;
		const location = hierarchyItemLocation(item, cwd);
		roots.push({
			name: item.name,
			file: location.file,
			line: location.line,
			supertypes: superOutcome.nodes,
			subtypes: subOutcome.nodes,
		});
	}

	const error = failedRequests > 0 ? `${failedRequests} type hierarchy request(s) failed` : undefined;
	const partial = error !== undefined;
	const exhaustiveness: ExhaustivenessKind = error ? exhaustivePartial(error) : exhaustiveAll();
	const provenance: Provenance = provenanceLsp(partial);
	return {
		schema: SIGNALS_SCHEMA_VERSION,
		action: "type_hierarchy",
		symbol: target.name,
		direction,
		depth,
		roots,
		provenance,
		exhaustiveness,
		error,
	};
}

async function walkTypeHierarchy(
	client: LspClient,
	root: TypeHierarchyItem,
	direction: "super" | "sub",
	depth: number,
	cwd: string,
	signal?: AbortSignal,
): Promise<TypeWalkOutcome> {
	const nodes: TypeHierarchyNode[] = [];
	const queue: PendingNode[] = [];
	const seen = new Set<string>([hierarchyItemKey(root)]);
	let failedRequests = 0;

	const first = await requestTypeChildren(client, root, direction, signal).catch(() => null);
	if (first === null) return { nodes, failedRequests: 1 };
	for (const item of first) {
		const key = hierarchyItemKey(item);
		if (seen.has(key)) continue;
		seen.add(key);
		const node = typeItemToNode(item, cwd);
		nodes.push(node);
		queue.push({ item, node, level: 1 });
	}

	let cursor = 0;
	while (cursor < queue.length) {
		const pending = queue[cursor++];
		if (!pending || pending.level >= depth) continue;
		const children = await requestTypeChildren(client, pending.item, direction, signal).catch(() => null);
		if (children === null) {
			failedRequests++;
			continue;
		}
		for (const item of children) {
			const key = hierarchyItemKey(item);
			if (seen.has(key)) continue;
			seen.add(key);
			const node = typeItemToNode(item, cwd);
			pending.node.children.push(node);
			queue.push({ item, node, level: pending.level + 1 });
		}
	}
	return { nodes, failedRequests };
}

async function requestTypeChildren(
	client: LspClient,
	item: TypeHierarchyItem,
	direction: "super" | "sub",
	signal?: AbortSignal,
): Promise<TypeHierarchyItem[]> {
	if (direction === "super") {
		const params: TypeHierarchySupertypesParams = { item };
		return (
			((await sendTypeHierarchyRequest(client, "typeHierarchy/supertypes", params, signal)) as
				| TypeHierarchyItem[]
				| null) ?? []
		);
	}
	const params: TypeHierarchySubtypesParams = { item };
	return (
		((await sendTypeHierarchyRequest(client, "typeHierarchy/subtypes", params, signal)) as
			| TypeHierarchyItem[]
			| null) ?? []
	);
}

async function sendTypeHierarchyRequest(
	client: LspClient,
	method: string,
	params: unknown,
	signal?: AbortSignal,
): Promise<unknown> {
	const timeoutSignal = AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS);
	const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	return sendRequest(client, method, params, effectiveSignal);
}

function activeTypeHierarchySupporters(): string[] {
	const names = getAllLspClients()
		.filter(client => advertisesHierarchyProvider(client, "type"))
		.map(hierarchyServerName);
	return [...new Set(names)].sort();
}

function errorResult(
	symbol: string,
	direction: TypeHierarchyDirection,
	depth: number,
	reason: string,
): TypeHierarchyResult {
	return {
		schema: SIGNALS_SCHEMA_VERSION,
		action: "type_hierarchy",
		symbol,
		direction,
		depth,
		roots: [],
		error: reason,
		provenance: provenanceUnknown(),
		exhaustiveness: exhaustivePartial(reason),
	};
}

function typeItemToNode(item: TypeHierarchyItem, cwd: string): TypeHierarchyNode {
	const location = hierarchyItemLocation(item, cwd);
	return { name: item.name, file: location.file, line: location.line, children: [] };
}

function hierarchyItemLocation(item: TypeHierarchyItem, cwd: string): { file: string; line: number } {
	const absolute = uriToFile(item.uri);
	const relative = path.relative(cwd, absolute);
	const file = relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : absolute;
	return { file, line: item.selectionRange.start.line + 1 };
}

function hierarchyItemKey(item: TypeHierarchyItem): string {
	return `${item.uri}:${item.selectionRange.start.line}:${item.selectionRange.start.character}:${item.name}`;
}

function appendTree(lines: string[], nodes: readonly TypeHierarchyNode[], indent: number): void {
	if (nodes.length === 0) {
		lines.push(`${"  ".repeat(indent)}(none)`);
		return;
	}
	for (const node of nodes) {
		lines.push(`${"  ".repeat(indent)}${node.name} — ${node.file}:${node.line}`);
		appendTreeChildren(lines, node.children, indent + 1);
	}
}

function appendTreeChildren(lines: string[], nodes: readonly TypeHierarchyNode[], indent: number): void {
	for (const node of nodes) {
		lines.push(`${"  ".repeat(indent)}${node.name} — ${node.file}:${node.line}`);
		appendTreeChildren(lines, node.children, indent + 1);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
