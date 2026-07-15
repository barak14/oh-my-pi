/**
 * findChangedSymbols — given a git base, return every function / class /
 * method whose body changed on the current branch (committed + tracked
 * uncommitted edits) plus, for each symbol, the union of its callers
 * across the workspace.
 *
 * Strategy:
 *   1. `git diff <base>` (working tree vs base — covers committed + tracked
 *      uncommitted changes). Parse `@@` hunks for every .ts / .tsx file.
 *   2. Parse each touched file with `ts.createSourceFile`. For each hunk,
 *      find the deepest enclosing function-like symbol.
 *   3. For each symbol, query `textDocument/references` via the configured
 *      LSP client to collect the caller union.
 *
 * v1 scope: TS / TSX only. Returns no symbol entry for non-TS file changes
 * (.json, .yaml, etc.) — listed under {@link ChangedSymbolsResult.outOfScopeFiles}.
 */

import path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import ts from "typescript";
import { getClientByLanguage, sendRequest } from "./client";
import type { Location, LspClient } from "./types";
import { fileToUri, uriToFile } from "./utils";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ChangedSymbolHit {
	/** Workspace-relative path. */
	file: string;
	/** 1-based line of the symbol's name token. */
	line: number;
	/** Identifier name; methods are `Class.method`. */
	name: string;
	/** `function` | `class` | `method` | `constructor`. */
	kind: string;
	/** Workspace-relative caller files, deduped, sorted. */
	callers: { file: string; line: number }[];
}

export interface ChangedSymbolsResult {
	/** Resolved git base ref (post-fallback). */
	base: string;
	symbols: ChangedSymbolHit[];
	/** Workspace-relative paths of changed non-TS files. */
	outOfScopeFiles: string[];
	scannedFiles: number;
	error: string | null;
}

export interface FindChangedSymbolsOptions {
	/** Git ref to diff against. Default: `origin/main`, fallback `main`. */
	base?: string;
	/**
	 * Override for caller resolution. When omitted, uses LSP
	 * `textDocument/references` via the first matching TS client.
	 * Provided for tests that don't need LSP coverage of callers.
	 */
	getReferences?: (input: {
		file: string;
		line: number; // 1-based
		character: number; // 1-based
	}) => Promise<Array<{ file: string; line: number }>>;
	/**
	 * Aborts the underlying `git rev-parse` / `git diff` invocations and
	 * stops the per-file ts.createSourceFile loop between iterations.
	 * Plumbed so the writethrough's wall-clock budget bounds this best-effort
	 * work — without it the call could outlast the writethrough timeout.
	 */
	signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

interface Hunk {
	startLine: number; // 1-based new-file line
	count: number;
}

interface FileDiff {
	file: string; // absolute
	hunks: Hunk[];
}

interface FoundSymbol {
	name: string;
	kind: string;
	start: number; // pos
	end: number; // pos
	declNode: ts.Node;
}

function toForwardSlash(p: string): string {
	return path.sep === "/" ? p : p.split(path.sep).join("/");
}

function relPath(file: string, workspaceRoot: string): string {
	return toForwardSlash(path.relative(workspaceRoot, file));
}

function isTsLike(filePath: string): boolean {
	return /\.(ts|tsx)$/.test(filePath);
}

/** Run a git command via Bun.spawn, capture trimmed stdout, throw on non-zero. */
async function git(
	args: readonly string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<{ stdout: string; exitCode: number; stderr: string }> {
	const proc = Bun.spawn({
		cmd: ["git", ...args],
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		// Bun.spawn aborts the child + closes pipes when the signal fires;
		// the awaits below then settle with the partial output and a
		// non-zero exit code, which callers already treat as failure.
		signal,
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	return { stdout, stderr, exitCode };
}

/**
 * Resolve the default git base. Prefers `origin/main`, falling back to
 * `main`. Returns the user-provided override unchanged when present.
 */
export async function resolveBase(cwd: string, requested?: string, signal?: AbortSignal): Promise<string> {
	if (requested && requested.length > 0) return requested;
	for (const candidate of ["origin/main", "main"]) {
		const { exitCode } = await git(["rev-parse", "--verify", "--quiet", candidate], cwd, signal);
		if (exitCode === 0) return candidate;
	}
	const merge = await git(["merge-base", "HEAD", "origin/HEAD"], cwd, signal);
	if (merge.exitCode === 0 && merge.stdout.trim().length > 0) return merge.stdout.trim();
	return "main";
}

async function collectChangedFiles(base: string, cwd: string, signal?: AbortSignal): Promise<FileDiff[]> {
	const { stdout, stderr, exitCode } = await git(["diff", "--diff-filter=AM", "--unified=0", base], cwd, signal);
	if (exitCode !== 0) {
		throw new Error(`git diff ${base} failed: ${stderr.trim() || `exit ${exitCode}`}`);
	}

	const out: FileDiff[] = [];
	let currentFile: string | null = null;
	let currentHunks: Hunk[] = [];
	for (const line of stdout.split("\n")) {
		const fileMatch = /^\+\+\+ b\/(.+)$/.exec(line);
		if (fileMatch) {
			if (currentFile !== null) out.push({ file: currentFile, hunks: currentHunks });
			currentFile = path.join(cwd, fileMatch[1] ?? "");
			currentHunks = [];
			continue;
		}
		const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunkMatch && currentFile) {
			currentHunks.push({
				startLine: Number(hunkMatch[1]),
				count: Number(hunkMatch[2] ?? "1"),
			});
		}
	}
	if (currentFile !== null) out.push({ file: currentFile, hunks: currentHunks });
	return out;
}

/**
 * Walk a SourceFile and collect every named function/class/method/property
 * with its byte-position range. Used to map hunks back to symbols.
 */
function collectSymbols(sf: ts.SourceFile): FoundSymbol[] {
	const out: FoundSymbol[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name) {
			out.push({
				name: node.name.text,
				kind: "function",
				start: node.getStart(sf),
				end: node.getEnd(),
				declNode: node.name,
			});
		} else if (ts.isClassDeclaration(node) && node.name) {
			const className = node.name.text;
			out.push({
				name: className,
				kind: "class",
				start: node.getStart(sf),
				end: node.getEnd(),
				declNode: node.name,
			});
			for (const member of node.members) {
				if (ts.isMethodDeclaration(member) && member.name) {
					const memberName = member.name;
					if (ts.isIdentifier(memberName) || ts.isStringLiteral(memberName)) {
						out.push({
							name: `${className}.${memberName.text}`,
							kind: "method",
							start: member.getStart(sf),
							end: member.getEnd(),
							declNode: memberName,
						});
					}
				}
				if (ts.isConstructorDeclaration(member)) {
					out.push({
						name: `${className}.constructor`,
						kind: "constructor",
						start: member.getStart(sf),
						end: member.getEnd(),
						declNode: member,
					});
				}
			}
		} else if (ts.isVariableStatement(node)) {
			for (const decl of node.declarationList.declarations) {
				if (
					ts.isIdentifier(decl.name) &&
					decl.initializer &&
					(ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
				) {
					out.push({
						name: decl.name.text,
						kind: "function",
						start: decl.getStart(sf),
						end: decl.getEnd(),
						declNode: decl.name,
					});
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(sf, visit);
	return out;
}

function symbolsAffectedByHunks(
	syms: readonly FoundSymbol[],
	sf: ts.SourceFile,
	hunks: readonly Hunk[],
): FoundSymbol[] {
	const matched = new Set<FoundSymbol>();
	for (const hunk of hunks) {
		const startLineZero = Math.max(0, hunk.startLine - 1);
		const lineMaxZero = Math.max(0, sf.getLineStarts().length - 1);
		const safeStartZero = Math.min(lineMaxZero, startLineZero);
		const hunkStartPos = sf.getPositionOfLineAndCharacter(safeStartZero, 0);
		const endLineZero = Math.max(0, hunk.startLine - 1 + Math.max(0, hunk.count - 1));
		const safeEndLineZero = Math.min(lineMaxZero, endLineZero);
		const lineStart = sf.getPositionOfLineAndCharacter(safeEndLineZero, 0);
		const lineEnd = sf.getLineEndOfPosition(lineStart);
		const hunkEndPos = lineEnd;

		// Pick the deepest (smallest range) symbol covering any part of the hunk.
		let best: FoundSymbol | null = null;
		let bestSpan = Number.POSITIVE_INFINITY;
		for (const s of syms) {
			const overlaps = !(s.end < hunkStartPos || s.start > hunkEndPos);
			if (!overlaps) continue;
			const span = s.end - s.start;
			if (span < bestSpan) {
				best = s;
				bestSpan = span;
			}
		}
		if (best) matched.add(best);
	}
	return [...matched];
}

/** Default reference resolver — uses the first matching TS LSP client. */
type GetReferences = NonNullable<FindChangedSymbolsOptions["getReferences"]>;

function defaultGetReferences(workspaceRoot: string, signal?: AbortSignal): GetReferences {
	return async ({ file, line, character }) => {
		const clients: LspClient[] = [];
		const seen = new Set<LspClient>();
		for (const lang of ["typescript", "javascript"]) {
			for (const c of getClientByLanguage(lang)) {
				if (seen.has(c)) continue;
				seen.add(c);
				clients.push(c);
			}
		}
		if (clients.length === 0) return [];

		const uri = fileToUri(file);
		const position = { line: line - 1, character: character - 1 };
		for (const client of clients) {
			try {
				const result = (await sendRequest(
					client,
					"textDocument/references",
					{
						textDocument: { uri },
						position,
						context: { includeDeclaration: false },
					},
					signal,
				)) as Location[] | null;
				if (!result) continue;
				const out: Array<{ file: string; line: number }> = [];
				for (const loc of result) {
					out.push({
						file: relPath(uriToFile(loc.uri), workspaceRoot),
						line: loc.range.start.line + 1,
					});
				}
				// Deduplicate by file:line.
				const dedup = new Map<string, { file: string; line: number }>();
				for (const r of out) dedup.set(`${r.file}:${r.line}`, r);
				const sorted = [...dedup.values()].sort((a, b) => {
					const fc = a.file.localeCompare(b.file);
					return fc !== 0 ? fc : a.line - b.line;
				});
				return sorted;
			} catch (err) {
				logger.debug("findChangedSymbols: references failed", {
					file,
					line,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return [];
	};
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function findChangedSymbols(
	cwd: string,
	opts: FindChangedSymbolsOptions = {},
): Promise<ChangedSymbolsResult> {
	const base = await resolveBase(cwd, opts.base, opts.signal);

	let diffs: FileDiff[];
	try {
		diffs = await collectChangedFiles(base, cwd, opts.signal);
	} catch (err) {
		return {
			base,
			symbols: [],
			outOfScopeFiles: [],
			scannedFiles: 0,
			error: err instanceof Error ? err.message : String(err),
		};
	}

	const tsDiffs = diffs.filter(d => isTsLike(d.file));
	const outOfScopeFiles = diffs.filter(d => !isTsLike(d.file)).map(d => relPath(d.file, cwd));

	const symbols: ChangedSymbolHit[] = [];
	let scannedFiles = 0;

	const getReferences = opts.getReferences ?? defaultGetReferences(cwd, opts.signal);

	for (const diff of tsDiffs) {
		// Bail between files when the caller's budget expires. Inner work
		// (file read, ts.createSourceFile, references probe) is cheap per
		// file but adds up across a wide diff.
		opts.signal?.throwIfAborted();
		let content: string;
		try {
			content = await Bun.file(diff.file).text();
		} catch {
			continue;
		}
		scannedFiles++;
		const sf = ts.createSourceFile(
			diff.file,
			content,
			ts.ScriptTarget.Latest,
			/* setParentNodes */ true,
			diff.file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
		);
		const allSyms = collectSymbols(sf);
		const matched = symbolsAffectedByHunks(allSyms, sf, diff.hunks);
		for (const m of matched) {
			const { line: line0, character: char0 } = sf.getLineAndCharacterOfPosition(m.declNode.getStart(sf));
			const callers =
				(await getReferences({
					file: diff.file,
					line: line0 + 1,
					character: char0 + 1,
				})) ?? [];
			symbols.push({
				file: relPath(diff.file, cwd),
				line: line0 + 1,
				name: m.name,
				kind: m.kind,
				callers,
			});
		}
	}

	return {
		base,
		symbols,
		outOfScopeFiles,
		scannedFiles,
		error: null,
	};
}

/**
 * Format a one-line summary suitable for the writethrough surface.
 * Empty-result form is `"changed_symbols: 0 symbols (vs <base>)"`.
 */
export function formatChangedSymbolsSummary(result: ChangedSymbolsResult): string {
	if (result.error) {
		return `changed_symbols: error vs \`${result.base}\` — ${result.error}`;
	}
	const symCount = result.symbols.length;
	const callerCount = new Set(result.symbols.flatMap(s => s.callers.map(c => `${c.file}:${c.line}`))).size;
	const symWord = `${symCount} symbol${symCount === 1 ? "" : "s"}`;
	const callerWord = `${callerCount} caller${callerCount === 1 ? "" : "s"}`;
	return `changed_symbols vs \`${result.base}\`: ${symWord}, ${callerWord}`;
}
