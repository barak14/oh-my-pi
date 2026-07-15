/**
 * JNI implementations runner.
 *
 * Two-source lookup, per the AOSP convention split:
 *
 *   1. Static — `JNIEXPORT … JNICALL Java_<mangled>(…)`. Resolved by
 *      asking the C/C++ LSP (clangd) to look up workspace symbols
 *      matching the canonical mangled short-form name.
 *
 *   2. Dynamic — a `JNINativeMethod` array passed to `RegisterNatives`.
 *      Resolved by greping for the literal `JNINativeMethod` token in
 *      C++ files (gitignore-aware via pi-natives), then parsing each
 *      hit with `findJniRegisterMethods` and matching rows whose
 *      `javaName` equals the requested method.
 *
 * No clangd configured? The static path returns 0 hits and the dynamic
 * scan still runs. No `.cpp` matches at all? We surface the expected
 * mangled name so the model can fall back to a manual grep.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { getClientByLanguage, sendRequest } from "../../client";
import type { LspClient, SymbolInformation } from "../../types";
import { uriToFile } from "../../utils";
import { getOrCompute } from "../indexer-cache";
import { javaToJniName } from "./name-mangling";
import { parseJniTarget } from "./parse-target";
import { findJniRegisterMethods } from "./register-methods-finder";

export interface JniImplementationsInput {
	target: string;
	/** Optional: cap the dynamic-registration text-scan. Default 256 files. */
	fileBudget?: number;
}

export interface JniImplementationsContext {
	cwd: string;
	signal?: AbortSignal;
}

const DEFAULT_DYNAMIC_SCAN_BUDGET = 256;
const CPP_EXTENSIONS: readonly string[] = [".cpp", ".cc", ".cxx", ".c"];

interface ImplementationHit {
	kind: "static" | "dynamic";
	/** Workspace-relative path with forward slashes. */
	file: string;
	line: number;
	col: number;
	/** Symbol display: mangled name for static, function expression for dynamic. */
	symbol: string;
	/** Set on dynamic hits — the JNINativeMethod row's signature cell. */
	signature?: string;
	/** Set on dynamic hits — the table variable name (e.g. `gMethods`). */
	table?: string;
}

export async function runJniImplementations(
	input: JniImplementationsInput,
	ctx: JniImplementationsContext,
): Promise<string> {
	const parsed = parseJniTarget(input.target);
	if ("error" in parsed) return `jni: ${parsed.error}`;
	if (parsed.direction === "reverse") {
		return (
			`jni: 'implementations' takes a Java-side target ('package.Class.method'); ` +
			`'${parsed.jniName}' is a JNI symbol — pass it to 'declaration' to recover the Java FQN, then re-run.`
		);
	}

	const shortName = javaToJniName(parsed.classFqn, parsed.methodName);
	const hits: ImplementationHit[] = [];

	// (a) Static: ask every clangd session for symbols matching the
	// mangled name. The mangled name is unique enough that we don't
	// worry about overload-suffix variants in v1.
	const staticHits = await searchClangdSessions(shortName, ctx.signal);
	for (const h of staticHits) {
		hits.push({
			kind: "static",
			file: relPath(ctx.cwd, uriToFile(h.location.uri)),
			line: h.location.range.start.line + 1,
			col: h.location.range.start.character + 1,
			symbol: h.name,
		});
	}

	// (b) Dynamic: cache-backed file list, then per-file parse.
	const candidates = await getDynamicScanCandidates(ctx.cwd, ctx.signal);
	const budget = input.fileBudget ?? DEFAULT_DYNAMIC_SCAN_BUDGET;
	const scanList = candidates.slice(0, budget);
	const dynamicHits = await scanDynamicRegistrations(ctx.cwd, scanList, parsed.methodName, ctx.signal);
	hits.push(...dynamicHits);

	if (hits.length === 0) {
		return [
			`No C++ implementations found for ${parsed.classFqn}.${parsed.methodName}.`,
			`  expected JNI symbol: ${shortName}`,
			`  searched: clangd workspace symbols (${staticHits.length} hits filtered) + ${scanList.length} candidate file(s) for JNINativeMethod tables`,
			`If this is a recently-added native, the LSP index may not have caught up — try \`reload\` or rebuild.`,
		].join("\n");
	}

	hits.sort(sortHits);
	const lines: string[] = [
		`implementations of ${parsed.classFqn}.${parsed.methodName} — ${hits.length} hit(s)`,
		`  expected JNI symbol: ${shortName}`,
	];
	for (const h of hits) {
		if (h.kind === "static") {
			lines.push(`  ${h.file}:${h.line}:${h.col}  static  ${h.symbol}`);
		} else {
			const sig = h.signature ? `  ${h.signature}` : "";
			const tbl = h.table ? `  [${h.table}]` : "";
			lines.push(`  ${h.file}:${h.line}:${h.col}  dynamic  ${h.symbol}${sig}${tbl}`);
		}
	}
	return lines.join("\n");
}

async function searchClangdSessions(query: string, signal: AbortSignal | undefined): Promise<SymbolInformation[]> {
	const clients = getClientByLanguage("cpp");
	if (clients.length === 0) return [];
	const out: SymbolInformation[] = [];
	await Promise.all(
		clients.map(async client => {
			const hits = await safeWorkspaceSymbol(client, query, signal);
			for (const hit of hits) {
				// Only keep exact-name matches — workspace-symbol can return
				// substring/fuzzy matches and the mangled name is long enough
				// that a partial match is a false positive.
				if (hit.name === query) out.push(hit);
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

/**
 * List of workspace-relative C/C++ files that mention `JNINativeMethod`.
 * Cached per-`cwd`; invalidated on writethrough of any C/C++ file.
 */
async function getDynamicScanCandidates(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	return getOrCompute(cwd, "jni", "dynamic-scan-candidates", async () => {
		const value = await scanForJniNativeMethodFiles(cwd, signal);
		return { value, watchedExtensions: CPP_EXTENSIONS };
	});
}

async function scanForJniNativeMethodFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
	const seen = new Set<string>();
	try {
		await grep(
			{
				pattern: "\\bJNINativeMethod\\b",
				path: cwd,
				glob: "*.{c,cc,cpp,cxx}",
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
		// pi-natives grep failed (binary missing, etc.) — return an empty
		// set; caller falls back to "no dynamic hits" prose.
		return [];
	}
	// Stable ordering for deterministic budget-trimming and tests.
	return Array.from(seen).sort();
}

async function scanDynamicRegistrations(
	cwd: string,
	relativePaths: readonly string[],
	methodName: string,
	signal: AbortSignal | undefined,
): Promise<ImplementationHit[]> {
	const hits: ImplementationHit[] = [];
	for (const rel of relativePaths) {
		if (signal?.aborted) break;
		const abs = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
		let text: string;
		try {
			text = await fs.readFile(abs, "utf8");
		} catch {
			continue;
		}
		const found = findJniRegisterMethods(text);
		const display = relPath(cwd, abs);
		for (const tbl of found.tables) {
			for (const row of tbl.rows) {
				if (row.javaName === methodName) {
					hits.push({
						kind: "dynamic",
						file: display,
						line: row.line,
						col: row.col,
						symbol: row.cppFunction,
						signature: row.signature,
						table: tbl.variable,
					});
				}
			}
		}
	}
	return hits;
}

function relPath(cwd: string, abs: string): string {
	const rel = path.relative(cwd, abs);
	if (!rel || rel.startsWith("..")) return abs.split(path.sep).join("/");
	return rel.split(path.sep).join("/");
}

function sortHits(a: ImplementationHit, b: ImplementationHit): number {
	if (a.kind !== b.kind) return a.kind === "static" ? -1 : 1;
	if (a.file !== b.file) return a.file < b.file ? -1 : 1;
	return a.line - b.line;
}
