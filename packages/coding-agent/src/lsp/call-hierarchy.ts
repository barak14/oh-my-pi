import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { ensureFileOpen, getOrCreateClient, sendRequest } from "./client";
import { getServersForFile, loadConfig } from "./config";
import { findGraphHintTarget, formatGraphHint } from "./graph/hints";
import {
	type ExhaustivenessKind,
	exhaustiveAll,
	exhaustiveFiltered,
	exhaustivePartial,
	type Provenance,
	provenanceLsp,
	provenanceUnknown,
	SIGNALS_SCHEMA_VERSION,
	type StructuredLspResult,
} from "./signals";
import { parseSymbolInput, resolveSymbolAcrossClients } from "./symbol-resolver";
import type {
	CallHierarchyIncomingCall,
	CallHierarchyIncomingCallsParams,
	CallHierarchyItem,
	CallHierarchyOutgoingCall,
	CallHierarchyOutgoingCallsParams,
	CallHierarchyPrepareParams,
	Location,
	LspClient,
	Position,
} from "./types";
import { fileToUri, resolveSymbolColumn, uriToFile } from "./utils";

export type CallHierarchyDirection = "in" | "out";
export type CallHierarchyEngine = "semantic" | "references (calls approximated by mentions)";

export interface CallHierarchyNode {
	name: string;
	file: string;
	line: number;
	character: number;
	source: "lsp";
	/** Nested calls in the requested direction. Kept as `callers` for references-engine result parity. */
	callers: CallHierarchyNode[];
}

export interface CallHierarchyResult extends StructuredLspResult {
	action: "call_hierarchy";
	symbol: string;
	direction: CallHierarchyDirection;
	depth: number;
	engine: CallHierarchyEngine;
	callers: CallHierarchyNode[];
	total_sites: number;
	error?: string;
}

export interface CallHierarchyOptions {
	cwd: string;
	symbol?: string;
	file?: string;
	/** 1-based source line. */
	line?: number;
	direction?: CallHierarchyDirection;
	depth?: number;
	signal?: AbortSignal;
}

export interface HierarchyTarget {
	client: LspClient;
	uri: string;
	position: Position;
	name: string;
}

export interface HierarchyTargetOptions {
	cwd: string;
	symbol?: string;
	file?: string;
	line?: number;
	signal?: AbortSignal;
}

const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 5;
const MAX_CALLERS_PER_HOP = 30;
const MAX_TOTAL_NODES = 200;
const PER_REQUEST_TIMEOUT_MS = 8_000;

interface WalkState {
	cwd: string;
	client: LspClient;
	signal?: AbortSignal;
	totalNodes: number;
	totalSites: number;
	failedRequests: number;
	seen: Set<string>;
}

interface SemanticPendingItem {
	item: CallHierarchyItem;
	parent: CallHierarchyNode[];
	level: number;
}

export function advertisesHierarchyProvider(client: LspClient, capability: "call" | "type"): boolean {
	const advertised =
		capability === "call"
			? client.serverCapabilities?.callHierarchyProvider
			: client.serverCapabilities?.typeHierarchyProvider;
	return advertised !== undefined && advertised !== null && advertised !== false;
}

export function hierarchyServerName(client: LspClient): string {
	return client.name || client.config.command;
}

export async function resolveHierarchyTarget(options: HierarchyTargetOptions): Promise<HierarchyTarget | null> {
	const { cwd, file, line, signal, symbol } = options;
	if (file) {
		const absoluteFile = path.isAbsolute(file) ? file : path.join(cwd, file);
		const servers = getServersForFile(loadConfig(cwd), absoluteFile);
		const selected = servers[0];
		if (!selected) return null;
		const [, config] = selected;
		const client = await getOrCreateClient(config, cwd, undefined, signal);
		await ensureFileOpen(client, absoluteFile, signal);
		const sourceLine = Math.max(1, Math.trunc(line ?? 1));
		const character = await resolveSymbolColumn(absoluteFile, sourceLine, symbol);
		return {
			client,
			uri: fileToUri(absoluteFile),
			position: { line: sourceLine - 1, character },
			name: symbol ?? `${file}:${sourceLine}`,
		};
	}

	if (!symbol) return null;
	const resolved = await resolveSymbolAcrossClients(parseSymbolInput(symbol), signal);
	const first = resolved[0];
	if (!first) return null;
	const targetFile = uriToFile(first.symbol.location.uri);
	await ensureFileOpen(first.client, targetFile, signal).catch(() => undefined);
	return {
		client: first.client,
		uri: first.symbol.location.uri,
		position: first.symbol.location.range.start,
		name: first.symbol.name,
	};
}

export async function runCallHierarchy(options: CallHierarchyOptions): Promise<CallHierarchyResult> {
	const depth = clampDepth(options.depth);
	const direction = options.direction ?? "in";
	const rawName = options.symbol ?? options.file ?? "(unknown)";
	const target = await resolveHierarchyTarget(options);
	if (!target) {
		return emptyResult(
			rawName,
			direction,
			depth,
			"references (calls approximated by mentions)",
			"symbol not found or no active LSP",
		);
	}

	if (advertisesHierarchyProvider(target.client, "call")) {
		return runSemanticHierarchy(options.cwd, target, direction, depth, options.signal);
	}

	if (direction === "out") {
		const server = hierarchyServerName(target.client);
		return emptyResult(
			target.name,
			direction,
			depth,
			"references (calls approximated by mentions)",
			`server "${server}" does not advertise callHierarchyProvider, so outgoing calls cannot be computed; references only approximate incoming calls from mentions`,
		);
	}

	return runReferencesHierarchy(options.cwd, target, depth, options.signal);
}

async function runSemanticHierarchy(
	cwd: string,
	target: HierarchyTarget,
	direction: CallHierarchyDirection,
	depth: number,
	signal?: AbortSignal,
): Promise<CallHierarchyResult> {
	let prepared: CallHierarchyItem[];
	try {
		const params: CallHierarchyPrepareParams = {
			textDocument: { uri: target.uri },
			position: target.position,
		};
		prepared =
			((await sendHierarchyRequest(target.client, "textDocument/prepareCallHierarchy", params, signal)) as
				| CallHierarchyItem[]
				| null) ?? [];
	} catch (error) {
		const reason = `prepareCallHierarchy failed on server "${hierarchyServerName(target.client)}": ${errorMessage(error)}`;
		return emptyResult(target.name, direction, depth, "semantic", reason);
	}

	const state: WalkState = {
		cwd,
		client: target.client,
		signal,
		totalNodes: 0,
		totalSites: 0,
		failedRequests: 0,
		seen: new Set(prepared.map(itemKey)),
	};
	const callers: CallHierarchyNode[] = [];
	await walkSemanticBreadthFirst(state, prepared, callers, direction, depth);

	return completedResult(target.name, direction, depth, "semantic", callers, state, false);
}

async function walkSemanticBreadthFirst(
	state: WalkState,
	roots: readonly CallHierarchyItem[],
	callers: CallHierarchyNode[],
	direction: CallHierarchyDirection,
	depth: number,
): Promise<void> {
	const queue: SemanticPendingItem[] = roots.map(item => ({ item, parent: callers, level: 0 }));
	let cursor = 0;
	while (cursor < queue.length && state.totalNodes < MAX_TOTAL_NODES) {
		const pending = queue[cursor++];
		if (!pending || pending.level >= depth) continue;
		const children = await requestSemanticChildren(state, pending.item, direction);
		const unique: CallHierarchyItem[] = [];
		for (const child of children) {
			const key = itemKey(child);
			if (state.seen.has(key)) continue;
			state.seen.add(key);
			unique.push(child);
		}

		for (const child of unique.slice(0, MAX_CALLERS_PER_HOP)) {
			if (state.totalNodes >= MAX_TOTAL_NODES) break;
			state.totalNodes++;
			const node = itemToNode(child, [], state.cwd);
			pending.parent.push(node);
			if (pending.level + 1 < depth) {
				queue.push({ item: child, parent: node.callers, level: pending.level + 1 });
			}
		}
	}
}

async function requestSemanticChildren(
	state: WalkState,
	item: CallHierarchyItem,
	direction: CallHierarchyDirection,
): Promise<CallHierarchyItem[]> {
	try {
		if (direction === "in") {
			const params: CallHierarchyIncomingCallsParams = { item };
			const calls =
				((await sendHierarchyRequest(state.client, "callHierarchy/incomingCalls", params, state.signal)) as
					| CallHierarchyIncomingCall[]
					| null) ?? [];
			state.totalSites += calls.length;
			return calls.map(call => call.from);
		}
		const params: CallHierarchyOutgoingCallsParams = { item };
		const calls =
			((await sendHierarchyRequest(state.client, "callHierarchy/outgoingCalls", params, state.signal)) as
				| CallHierarchyOutgoingCall[]
				| null) ?? [];
		state.totalSites += calls.length;
		return calls.map(call => call.to);
	} catch (error) {
		state.failedRequests++;
		logger.debug("call-hierarchy: semantic request failed", {
			server: hierarchyServerName(state.client),
			direction,
			error: errorMessage(error),
		});
		return [];
	}
}

async function runReferencesHierarchy(
	cwd: string,
	target: HierarchyTarget,
	depth: number,
	signal?: AbortSignal,
): Promise<CallHierarchyResult> {
	const state: WalkState = {
		cwd,
		client: target.client,
		signal,
		totalNodes: 0,
		totalSites: 0,
		failedRequests: 0,
		seen: new Set<string>(),
	};
	const callers = await walkReferencesLevel(state, target.uri, target.position, depth);
	return completedResult(
		target.name,
		"in",
		depth,
		"references (calls approximated by mentions)",
		callers,
		state,
		true,
	);
}

async function walkReferencesLevel(
	state: WalkState,
	uri: string,
	position: Position,
	remainingDepth: number,
): Promise<CallHierarchyNode[]> {
	if (remainingDepth <= 0 || state.totalNodes >= MAX_TOTAL_NODES) return [];

	let references: Location[];
	try {
		const result = (await sendHierarchyRequest(
			state.client,
			"textDocument/references",
			{ textDocument: { uri }, position, context: { includeDeclaration: false } },
			state.signal,
		)) as Location[] | null;
		references = result ?? [];
	} catch (error) {
		state.failedRequests++;
		logger.debug("call-hierarchy: references request failed", { uri, error: errorMessage(error) });
		return [];
	}

	state.totalSites += references.length;
	const unique: Location[] = [];
	for (const location of references) {
		const key = `${location.uri}:${location.range.start.line}`;
		if (state.seen.has(key)) continue;
		state.seen.add(key);
		unique.push(location);
	}

	const nodes: CallHierarchyNode[] = [];
	for (const location of unique.slice(0, MAX_CALLERS_PER_HOP)) {
		if (state.totalNodes >= MAX_TOTAL_NODES) break;
		state.totalNodes++;
		const descendants =
			remainingDepth > 1
				? await walkReferencesLevel(state, location.uri, location.range.start, remainingDepth - 1)
				: [];
		const file = displayFile(location.uri, state.cwd);
		const line = location.range.start.line + 1;
		nodes.push({
			name: `${file}:${line}`,
			file,
			line,
			character: location.range.start.character + 1,
			source: "lsp",
			callers: descendants,
		});
	}
	return nodes;
}

async function sendHierarchyRequest(
	client: LspClient,
	method: string,
	params: unknown,
	signal?: AbortSignal,
): Promise<unknown> {
	const timeoutSignal = AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS);
	const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	return sendRequest(client, method, params, effectiveSignal);
}

async function completedResult(
	symbol: string,
	direction: CallHierarchyDirection,
	depth: number,
	engine: CallHierarchyEngine,
	callers: CallHierarchyNode[],
	state: WalkState,
	emptyReferencesArePartial: boolean,
): Promise<CallHierarchyResult> {
	const truncated = state.totalSites > state.totalNodes;
	let exhaustiveness: ExhaustivenessKind;
	let provenance: Provenance;
	let error: string | undefined;
	if (state.failedRequests > 0) {
		error = `${state.failedRequests} hierarchy request(s) failed`;
		exhaustiveness = exhaustivePartial(error);
		provenance = provenanceLsp(true);
	} else if (emptyReferencesArePartial && state.totalNodes === 0) {
		exhaustiveness = exhaustivePartial("no reference results returned");
		provenance = provenanceUnknown();
	} else {
		exhaustiveness = truncated ? exhaustiveFiltered(state.totalNodes, state.totalSites) : exhaustiveAll();
		provenance = provenanceLsp();
	}
	return {
		schema: SIGNALS_SCHEMA_VERSION,
		action: "call_hierarchy",
		symbol,
		direction,
		depth,
		engine,
		callers,
		total_sites: state.totalSites,
		provenance,
		exhaustiveness,
		error,
		next_step: await nextStepHint(symbol, callers, truncated, state.cwd),
	};
}

/**
 * Cap-hit walks point at `lsp graph` for a compressed call neighborhood
 * (gated on graph presence / freshness / exact-label node match); every
 * other non-empty result keeps the inspect pivot.
 */
async function nextStepHint(
	symbol: string,
	callers: CallHierarchyNode[],
	truncated: boolean,
	cwd: string,
): Promise<string | undefined> {
	if (callers.length === 0) return undefined;
	if (truncated && (await findGraphHintTarget(cwd, symbol))) {
		return formatGraphHint(symbol, "call");
	}
	return `lsp inspect(symbol: '${escapeSingleQuotes(symbol)}')`;
}

function emptyResult(
	symbol: string,
	direction: CallHierarchyDirection,
	depth: number,
	engine: CallHierarchyEngine,
	reason: string,
): CallHierarchyResult {
	return {
		schema: SIGNALS_SCHEMA_VERSION,
		action: "call_hierarchy",
		symbol,
		direction,
		depth,
		engine,
		callers: [],
		total_sites: 0,
		error: reason,
		provenance: provenanceUnknown(),
		exhaustiveness: exhaustivePartial(reason),
		fall_through: direction === "in" ? `search(pattern: '${escapeSingleQuotes(symbol)}', paths: ['./'])` : undefined,
	};
}

function itemToNode(item: CallHierarchyItem, callers: CallHierarchyNode[], cwd: string): CallHierarchyNode {
	const file = displayFile(item.uri, cwd);
	return {
		name: item.name,
		file,
		line: item.selectionRange.start.line + 1,
		character: item.selectionRange.start.character + 1,
		source: "lsp",
		callers,
	};
}

function itemKey(item: CallHierarchyItem): string {
	return `${item.uri}:${item.selectionRange.start.line}:${item.selectionRange.start.character}:${item.name}`;
}

function displayFile(uri: string, cwd: string): string {
	const absolute = uriToFile(uri);
	const relative = path.relative(cwd, absolute);
	return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : absolute;
}

function clampDepth(depth: number | undefined): number {
	return Math.min(MAX_DEPTH, Math.max(1, Math.trunc(depth ?? DEFAULT_DEPTH)));
}

function escapeSingleQuotes(value: string): string {
	return value.replaceAll("'", "\\'");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
