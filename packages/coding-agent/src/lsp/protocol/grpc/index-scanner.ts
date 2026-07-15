/**
 * gRPC `.proto` workspace scanner.
 *
 * Walks the workspace for `.proto` files via pi-natives `grep`
 * (gitignore-aware; same single-character probe trick HIDL uses),
 * parses each via `parser.ts`, and keys the results by service /
 * message / enum FQN + short name for the resolver and runners.
 *
 * Honours `.omp/scope.yaml` when present (filters indexedRoots /
 * skipRoots post-hoc). Cached per-`cwd` via `protocol/indexer-cache`,
 * invalidated by writethrough on any `.proto` change.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { getOrCompute } from "../indexer-cache";
import { loadScopeOverride } from "../scope-config";
import {
	type ProtoEnumForward,
	type ProtoFile,
	type ProtoMessageForward,
	type ProtoService,
	parseProto,
} from "./parser";

const PROTO_EXTENSIONS: readonly string[] = [".proto"];

export interface GrpcIndexEntry {
	/** Workspace-relative path with forward slashes. */
	file: string;
	parsed: ProtoFile;
}

export interface GrpcIndexDiagnostic {
	severity: "warning" | "error";
	file: string;
	message: string;
}

export interface GrpcIndex {
	/** FQN → owning entry (services / messages / enums). Last write wins on collision. */
	byFqn: Map<string, GrpcIndexEntry>;
	/** Short name → entries declaring that name (length>1 ⇒ ambiguous). */
	byShortName: Map<string, GrpcIndexEntry[]>;
	entries: GrpcIndexEntry[];
	diagnostics: GrpcIndexDiagnostic[];
	stats: {
		filesScanned: number;
		services: number;
		messages: number;
		enums: number;
	};
}

/**
 * Cache-backed entry point. Subsequent calls for the same `cwd` reuse
 * the parsed index until a `.proto` writethrough invalidates it.
 */
export async function getGrpcIndex(cwd: string, signal: AbortSignal | undefined): Promise<GrpcIndex> {
	return getOrCompute(cwd, "grpc", "proto-index", async () => {
		const value = await buildGrpcIndex(cwd, signal);
		return { value, watchedExtensions: PROTO_EXTENSIONS };
	});
}

async function buildGrpcIndex(cwd: string, signal: AbortSignal | undefined): Promise<GrpcIndex> {
	const index: GrpcIndex = {
		byFqn: new Map(),
		byShortName: new Map(),
		entries: [],
		diagnostics: [],
		stats: { filesScanned: 0, services: 0, messages: 0, enums: 0 },
	};

	const override = await loadScopeOverride(cwd);
	const indexedRoots = override?.indexedRoots ?? null;
	const skipRoots = override?.skipRoots ?? null;

	const allFiles = await listProtoFiles(cwd, signal);
	const filtered = applyScopeFilter(allFiles, indexedRoots, skipRoots);

	for (const rel of filtered) {
		if (signal?.aborted) break;
		const abs = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
		let text: string;
		try {
			text = await fs.readFile(abs, "utf8");
		} catch (err) {
			index.diagnostics.push({
				severity: "warning",
				file: rel,
				message: `read failed: ${err instanceof Error ? err.message : String(err)}`,
			});
			continue;
		}
		const result = parseProto(text, rel);
		const parsed = result.file;
		for (const d of parsed.diagnostics) {
			if (d.severity === "error") {
				index.diagnostics.push({
					severity: "error",
					file: `${rel}:${d.line}`,
					message: d.message,
				});
			}
		}
		const entry: GrpcIndexEntry = { file: rel, parsed };
		index.entries.push(entry);
		index.stats.filesScanned++;
		for (const decl of parsed.declarations) {
			index.byFqn.set(decl.fqn, entry);
			const bucket = index.byShortName.get(decl.name) ?? [];
			bucket.push(entry);
			index.byShortName.set(decl.name, bucket);
			if (isService(decl)) index.stats.services++;
			else if (isMessage(decl)) index.stats.messages++;
			else if (isEnum(decl)) index.stats.enums++;
		}
	}

	index.entries.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	return index;
}

function isService(d: { kind: string }): d is ProtoService {
	return d.kind === "service";
}
function isMessage(d: { kind: string }): d is ProtoMessageForward {
	return d.kind === "message-forward";
}
function isEnum(d: { kind: string }): d is ProtoEnumForward {
	return d.kind === "enum-forward";
}

function applyScopeFilter(files: string[], indexedRoots: string[] | null, skipRoots: string[] | null): string[] {
	if (!indexedRoots && !skipRoots) return files;
	const normIndexed = indexedRoots?.map(normalizeScopeRoot) ?? null;
	const normSkip = skipRoots?.map(normalizeScopeRoot) ?? null;
	return files.filter(rel => {
		const norm = rel.split(path.sep).join("/");
		if (normIndexed && normIndexed.length > 0) {
			const inScope = normIndexed.some(root => root === "" || norm === root || norm.startsWith(`${root}/`));
			if (!inScope) return false;
		}
		if (normSkip && normSkip.length > 0) {
			const skipped = normSkip.some(root => root !== "" && (norm === root || norm.startsWith(`${root}/`)));
			if (skipped) return false;
		}
		return true;
	});
}

function normalizeScopeRoot(root: string): string {
	let r = root.split(path.sep).join("/").trim();
	if (r === "." || r === "./") return "";
	if (r.startsWith("./")) r = r.slice(2);
	if (r.endsWith("/")) r = r.slice(0, -1);
	return r;
}

async function listProtoFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	try {
		await grep(
			{
				// `.` matches any char on at least one line — used as a cheap
				// "this file has any content" probe so the grepper enumerates
				// the file via FilesWithMatches mode.
				pattern: ".",
				path: cwd,
				glob: "*.proto",
				mode: GrepOutputMode.FilesWithMatches,
				gitignore: true,
				hidden: false,
				signal,
			},
			(err, match) => {
				if (err) return;
				if (match.path) seen.add(match.path);
			},
		);
	} catch {
		return [];
	}
	return Array.from(seen).sort();
}

/**
 * Adapter view that exposes the GrpcIndex through the
 * `resolver.ProtoIndex` contract (`byFqn` and `byShortName` keyed to
 * the resolver's `ProtoFile` shape, which `entry.parsed` already
 * satisfies).
 */
export function toProtoIndexView(index: GrpcIndex): {
	byFqn: Map<string, ProtoFile>;
	byShortName: Map<string, ProtoFile[]>;
} {
	const byFqn = new Map<string, ProtoFile>();
	for (const [fqn, entry] of index.byFqn) byFqn.set(fqn, entry.parsed);
	const byShortName = new Map<string, ProtoFile[]>();
	for (const [name, entries] of index.byShortName) {
		byShortName.set(
			name,
			entries.map(e => e.parsed),
		);
	}
	return { byFqn, byShortName };
}
