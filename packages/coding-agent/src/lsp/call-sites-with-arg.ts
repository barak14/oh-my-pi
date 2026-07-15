/**
 * call_sites_with_arg — every caller of `name`, showing what's passed at
 * `argIndex`, with the argument classified as
 * `literal | named-constant | dynamic | missing` and the resolved value
 * when classifiable. Pure module; no LSP, no globals beyond a bounded
 * `ts.Program` cache (LRU=4, mtime-invalidated).
 *
 * Limitation: class-method targets are split on the *last* dot.
 * Deeply nested namespace forms (`A.B.Foo.bar`) won't resolve cleanly —
 * the leading dotted segment is treated as a single class name. v1
 * limitation; pass the bare class name when nested.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import * as ts from "typescript";
import { TRUNCATE_LENGTHS } from "../tools/render-utils";
import { findNearestTsconfig, findRootTsconfigsForWorkspace } from "./tsconfig";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ArgKind = "literal" | "named-constant" | "dynamic" | "missing";

export interface CallSiteHit {
	file: string;
	line: number;
	argText: string;
	kind: ArgKind;
	value: string | null;
	callText: string;
}

export interface CallSitesWithArgOptions {
	name: string;
	argIndex: number;
	valueFilter?: string;
	tsconfig?: string;
	path?: string;
}

export interface CallSitesWithArgResult {
	symbolName: string;
	argIndex: number;
	declarationLocation: { file: string; line: number } | null;
	totalCalls: number;
	hits: CallSiteHit[];
	filtered: boolean;
	error: string | null;
}

// ---------------------------------------------------------------------------
// Program cache (module-level, LRU=4, mtime-invalidated)
// ---------------------------------------------------------------------------

interface CacheEntry {
	mtime: number;
	program: ts.Program;
}

const PROGRAM_CACHE_LIMIT = 4;
const programCache = new Map<string, CacheEntry>();

/** Test seam: clear the cache between unrelated fixtures. */
export function _clearProgramCacheForTests(): void {
	programCache.clear();
}

async function tsconfigMtime(tsconfigPath: string): Promise<number | null> {
	try {
		const stat = await fs.stat(tsconfigPath);
		return stat.mtimeMs;
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

function buildProgram(tsconfigPath: string): ts.Program | null {
	const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
	if (read.error) return null;
	const host: ts.ParseConfigHost = {
		useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
		readDirectory: ts.sys.readDirectory,
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
	};
	const parsed = ts.parseJsonConfigFileContent(read.config, host, path.dirname(tsconfigPath));
	return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

async function getOrCreateProgram(tsconfigPath: string): Promise<{ program: ts.Program; cold: boolean } | null> {
	const mtime = await tsconfigMtime(tsconfigPath);
	if (mtime === null) return null;

	const existing = programCache.get(tsconfigPath);
	if (existing && existing.mtime === mtime) {
		// LRU touch
		programCache.delete(tsconfigPath);
		programCache.set(tsconfigPath, existing);
		return { program: existing.program, cold: false };
	}

	const t0 = performance.now();
	const program = buildProgram(tsconfigPath);
	const cost = performance.now() - t0;
	if (!program) return null;

	programCache.delete(tsconfigPath);
	programCache.set(tsconfigPath, { mtime, program });
	while (programCache.size > PROGRAM_CACHE_LIMIT) {
		const oldest = programCache.keys().next().value;
		if (oldest === undefined) break;
		programCache.delete(oldest);
	}
	logger.debug(
		`call_sites_with_arg: cold program build ${path.basename(tsconfigPath)} in ${cost.toFixed(0)}ms (cache size=${programCache.size})`,
	);
	return { program, cold: true };
}

// ---------------------------------------------------------------------------
// Path utilities
// ---------------------------------------------------------------------------

function toForwardSlash(p: string): string {
	return path.sep === "/" ? p : p.split(path.sep).join("/");
}

function relPath(file: string, cwd: string): string {
	return toForwardSlash(path.relative(cwd, file));
}

function resolveAgainstCwd(cwd: string, value: string): string {
	return path.isAbsolute(value) ? value : path.resolve(cwd, value);
}

// ---------------------------------------------------------------------------
// Tsconfig selection
// ---------------------------------------------------------------------------

async function pickTsconfig(cwd: string, opts: CallSitesWithArgOptions): Promise<string | null> {
	if (opts.tsconfig) {
		return resolveAgainstCwd(cwd, opts.tsconfig);
	}
	const workspaceRoot = path.join(cwd, "tsconfig.json");
	const nearest = await findNearestTsconfig(workspaceRoot);
	if (nearest) return nearest;
	const all = await findRootTsconfigsForWorkspace(cwd);
	return all[0] ?? null;
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

interface TargetMatch {
	symbol: ts.Symbol;
	sourceFile: ts.SourceFile;
	anchor: ts.Node;
}

type TargetResult = TargetMatch | { ambiguous: TargetMatch[] } | null;

function findTopLevelTarget(program: ts.Program, checker: ts.TypeChecker, name: string): TargetResult {
	const matches: TargetMatch[] = [];
	for (const sf of program.getSourceFiles()) {
		if (sf.isDeclarationFile) continue;
		ts.forEachChild(sf, node => {
			if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
				const sym = checker.getSymbolAtLocation(node.name);
				if (sym) matches.push({ symbol: sym, sourceFile: sf, anchor: node.name });
				return;
			}
			if (ts.isVariableStatement(node)) {
				for (const decl of node.declarationList.declarations) {
					if (!ts.isIdentifier(decl.name) || decl.name.text !== name) continue;
					if (
						decl.initializer &&
						(ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
					) {
						const sym = checker.getSymbolAtLocation(decl.name);
						if (sym) matches.push({ symbol: sym, sourceFile: sf, anchor: decl.name });
					}
				}
			}
		});
	}
	if (matches.length === 0) return null;
	if (matches.length > 1) return { ambiguous: matches };
	return matches[0]!;
}

function findClassMethodTarget(
	program: ts.Program,
	checker: ts.TypeChecker,
	className: string,
	methodName: string,
): TargetResult {
	const matches: TargetMatch[] = [];
	for (const sf of program.getSourceFiles()) {
		if (sf.isDeclarationFile) continue;
		ts.forEachChild(sf, node => {
			if (!ts.isClassDeclaration(node) || !node.name || node.name.text !== className) return;
			for (const member of node.members) {
				if (!ts.isMethodDeclaration(member)) continue;
				const memberName = member.name;
				if (!memberName) continue;
				if (!ts.isIdentifier(memberName) && !ts.isStringLiteral(memberName)) continue;
				if (memberName.text !== methodName) continue;
				const sym = checker.getSymbolAtLocation(memberName);
				if (sym) matches.push({ symbol: sym, sourceFile: sf, anchor: memberName });
			}
		});
	}
	if (matches.length === 0) return null;
	if (matches.length > 1) return { ambiguous: matches };
	return matches[0]!;
}

function findTarget(program: ts.Program, checker: ts.TypeChecker, name: string): TargetResult {
	const dotIdx = name.lastIndexOf(".");
	if (dotIdx === -1) return findTopLevelTarget(program, checker, name);
	return findClassMethodTarget(program, checker, name.slice(0, dotIdx), name.slice(dotIdx + 1));
}

// ---------------------------------------------------------------------------
// Argument classification
// ---------------------------------------------------------------------------

function unwrapCasts(expr: ts.Expression): ts.Expression {
	let cur = expr;
	while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur)) {
		cur = cur.expression;
	}
	return cur;
}

function getCalleeSymbol(call: ts.CallExpression, checker: ts.TypeChecker): ts.Symbol | undefined {
	const expr = unwrapCasts(call.expression);
	if (ts.isIdentifier(expr)) return checker.getSymbolAtLocation(expr);
	if (ts.isPropertyAccessExpression(expr)) {
		const direct = checker.getSymbolAtLocation(expr.name);
		if (direct) return direct;
		const receiverType = checker.getTypeAtLocation(unwrapCasts(expr.expression));
		return receiverType.getProperty(expr.name.text);
	}
	if (ts.isElementAccessExpression(expr) && expr.argumentExpression && ts.isStringLiteral(expr.argumentExpression)) {
		const receiverType = checker.getTypeAtLocation(unwrapCasts(expr.expression));
		return receiverType.getProperty(expr.argumentExpression.text);
	}
	return checker.getSymbolAtLocation(expr);
}

function unalias(sym: ts.Symbol | undefined, checker: ts.TypeChecker): ts.Symbol | undefined {
	if (!sym) return undefined;
	return sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
}

function symbolMatchesTarget(candidate: ts.Symbol | undefined, target: ts.Symbol, checker: ts.TypeChecker): boolean {
	const c = unalias(candidate, checker);
	if (!c) return false;
	if (c === target) return true;
	const cDecl = c.declarations?.[0];
	const tDecl = target.declarations?.[0];
	return cDecl !== undefined && cDecl === tDecl;
}

interface ArgClassification {
	kind: ArgKind;
	value: string | null;
}

function classifyArg(arg: ts.Expression, checker: ts.TypeChecker): ArgClassification {
	const inner = unwrapCasts(arg);
	if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
		return { kind: "literal", value: inner.text };
	}
	if (ts.isNumericLiteral(inner)) return { kind: "literal", value: inner.text };
	if (inner.kind === ts.SyntaxKind.TrueKeyword) return { kind: "literal", value: "true" };
	if (inner.kind === ts.SyntaxKind.FalseKeyword) return { kind: "literal", value: "false" };
	if (inner.kind === ts.SyntaxKind.NullKeyword) return { kind: "literal", value: "null" };
	if (ts.isIdentifier(inner) && inner.text === "undefined") {
		return { kind: "literal", value: "undefined" };
	}
	if (ts.isIdentifier(inner)) {
		const sym = checker.getSymbolAtLocation(inner);
		if (sym) {
			const aliased = unalias(sym, checker);
			const decl = aliased?.declarations?.[0];
			if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
				// Only resolve `const` declarations.
				const list = decl.parent;
				const isConst = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
				if (isConst) {
					const init = unwrapCasts(decl.initializer);
					if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
						return { kind: "named-constant", value: init.text };
					}
					if (ts.isNumericLiteral(init)) {
						return { kind: "named-constant", value: init.text };
					}
					if (init.kind === ts.SyntaxKind.TrueKeyword) {
						return { kind: "named-constant", value: "true" };
					}
					if (init.kind === ts.SyntaxKind.FalseKeyword) {
						return { kind: "named-constant", value: "false" };
					}
				}
			}
		}
		return { kind: "dynamic", value: null };
	}
	return { kind: "dynamic", value: null };
}

// ---------------------------------------------------------------------------
// Truncation
// ---------------------------------------------------------------------------

function truncateContent(s: string): string {
	const compact = s.replace(/\s+/g, " ").trim();
	const max = TRUNCATE_LENGTHS.CONTENT;
	return compact.length > max ? `${compact.slice(0, max - 3)}...` : compact;
}

// ---------------------------------------------------------------------------
// Caller walk
// ---------------------------------------------------------------------------

interface CollectedHits {
	totalCalls: number;
	hits: CallSiteHit[];
}

function collectCallSites(
	program: ts.Program,
	checker: ts.TypeChecker,
	target: TargetMatch,
	argIndex: number,
	valueFilter: string | undefined,
	pathFilter: string | undefined,
	cwd: string,
): CollectedHits {
	const hits: CallSiteHit[] = [];
	let totalCalls = 0;

	for (const sf of program.getSourceFiles()) {
		if (sf.isDeclarationFile) continue;
		if (pathFilter) {
			const fileNorm = sf.fileName;
			if (
				fileNorm !== pathFilter &&
				!fileNorm.startsWith(`${pathFilter}/`) &&
				!fileNorm.startsWith(`${pathFilter}${path.sep}`)
			) {
				continue;
			}
		}
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node)) {
				const calleeSym = getCalleeSymbol(node, checker);
				if (symbolMatchesTarget(calleeSym, target.symbol, checker)) {
					totalCalls++;
					const arg = node.arguments[argIndex];
					let classification: ArgClassification;
					let argText: string;
					if (!arg) {
						classification = { kind: "missing", value: null };
						argText = "<missing>";
					} else {
						classification = classifyArg(arg, checker);
						argText = truncateContent(arg.getText(sf));
					}
					const drop =
						valueFilter !== undefined &&
						(classification.kind === "dynamic" ||
							classification.kind === "missing" ||
							classification.value !== valueFilter);
					if (!drop) {
						const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
						hits.push({
							file: relPath(sf.fileName, cwd),
							line: line + 1,
							argText,
							kind: classification.kind,
							value: classification.value,
							callText: truncateContent(node.getText(sf)),
						});
					}
				}
			}
			ts.forEachChild(node, visit);
		};
		ts.forEachChild(sf, visit);
	}
	return { hits, totalCalls };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

function emptyResult(opts: CallSitesWithArgOptions, error: string): CallSitesWithArgResult {
	return {
		symbolName: opts.name,
		argIndex: opts.argIndex,
		declarationLocation: null,
		totalCalls: 0,
		hits: [],
		filtered: opts.valueFilter !== undefined,
		error,
	};
}

export async function findCallSitesWithArg(
	cwd: string,
	opts: CallSitesWithArgOptions,
): Promise<CallSitesWithArgResult> {
	if (!Number.isInteger(opts.argIndex) || opts.argIndex < 0) {
		return emptyResult(opts, "`argIndex` must be a non-negative integer.");
	}
	if (!opts.name || typeof opts.name !== "string") {
		return emptyResult(opts, "`name` is required.");
	}

	const tsconfigPath = await pickTsconfig(cwd, opts);
	if (!tsconfigPath) {
		return emptyResult(opts, "no tsconfig.json discoverable from workspace root");
	}

	const t0 = performance.now();
	const built = await getOrCreateProgram(tsconfigPath);
	if (!built) {
		return emptyResult(opts, `failed to build ts.Program from ${relPath(tsconfigPath, cwd)}`);
	}
	const { program, cold } = built;
	const checker = program.getTypeChecker();

	const target = findTarget(program, checker, opts.name);
	if (target === null) {
		return emptyResult(
			opts,
			`target not found: no top-level function or class method named '${opts.name}' in the program. For methods use 'Class.method'.`,
		);
	}
	if ("ambiguous" in target) {
		const lines = target.ambiguous.map(m => {
			const { line } = m.sourceFile.getLineAndCharacterOfPosition(m.anchor.getStart(m.sourceFile));
			return `  ${relPath(m.sourceFile.fileName, cwd)}:${line + 1}`;
		});
		return emptyResult(opts, `ambiguous target '${opts.name}' — multiple declarations match:\n${lines.join("\n")}`);
	}

	const { line: declLine } = target.sourceFile.getLineAndCharacterOfPosition(
		target.anchor.getStart(target.sourceFile),
	);
	const declarationLocation = {
		file: relPath(target.sourceFile.fileName, cwd),
		line: declLine + 1,
	};

	const resolvedPathFilter = opts.path ? resolveAgainstCwd(cwd, opts.path) : undefined;
	const { hits, totalCalls } = collectCallSites(
		program,
		checker,
		target,
		opts.argIndex,
		opts.valueFilter,
		resolvedPathFilter,
		cwd,
	);

	const elapsed = performance.now() - t0;
	logger.debug(
		`call_sites_with_arg: name=${opts.name} argIndex=${opts.argIndex} cold=${cold} totalCalls=${totalCalls} hits=${hits.length} in ${elapsed.toFixed(0)}ms`,
	);

	return {
		symbolName: opts.name,
		argIndex: opts.argIndex,
		declarationLocation,
		totalCalls,
		hits,
		filtered: opts.valueFilter !== undefined,
		error: null,
	};
}
