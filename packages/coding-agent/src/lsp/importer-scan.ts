/**
 * Find files that import a target file via TS/JS import/require/export statements.
 *
 * Strategy:
 * 1. Use pi-natives grep over the workspace for the target's basename inside
 *    quoted import paths (cheap pre-filter, narrows the candidate set —
 *    false positives are tolerable here since the JS-side resolver verifies).
 * 2. If the target lives inside a workspace package (nearest `package.json`
 *    has a `name` field), a second grep pass finds files that import via the
 *    package alias (`from "<pkg>"` for the barrel, `from "<pkg>/<rel>"` for
 *    direct subpath access). Bare-alias matches require the package barrel
 *    to re-export the target (one hop, optionally one inner-barrel hop) so
 *    we don't flag every consumer of the package as a downstream of every
 *    file inside it.
 * 3. For each candidate, parse ES/CJS import patterns and try every
 *    resolution: relative/absolute specifiers via TS/JS extension fallbacks
 *    and directory-index resolution (mirrors Node + tsserver), plus
 *    workspace-alias matches against the package metadata above.
 * 4. Return the candidates whose any resolved import target equals
 *    `targetFile`.
 *
 * v1 scope: TS/JS only. Other-language import conventions (Python, Java,
 * Kotlin, Go, Rust) have different shapes and don't propagate here.
 *
 * Hop budget: relative imports are single-hop. Workspace alias resolution
 * follows up to one inner-barrel hop (e.g. `pkg/index.ts` → `pkg/sub/index.ts`
 * → `pkg/sub/foo.ts`) before giving up.
 *
 * Concurrency: every filesystem probe is asynchronous and signal-aware so
 * the per-candidate loop yields to the event loop and aborts promptly when
 * the writethrough timeout (or caller signal) fires. Earlier revisions used
 * synchronous `fs.statSync`/`fs.existsSync`/`fs.readFileSync` which blocked
 * the JS thread for the duration of the scan — fine on small trees,
 * minutes-long freezes on a multi-package monorepo where alias-grep
 * candidates run into the hundreds.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";

const TS_JS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const RESOLUTION_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const TS_JS_GLOB = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

/**
 * Maximum barrel-re-export hops considered when verifying that a workspace
 * package's barrel reaches the target. Two covers `pkg/index.ts` →
 * `pkg/sub/index.ts` → leaf, which is the deepest re-export shape we see in
 * practice.
 */
const MAX_BARREL_HOPS = 2;

/** Match both ES imports and CommonJS requires. Captures the specifier. */
const IMPORT_PATTERNS: RegExp[] = [
	// import ... from '...'
	/\bimport\s+(?:[^;'"`]+\s+from\s+)?['"]([^'"]+)['"]/g,
	// import('...')
	/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
	// export ... from '...'  (covers: `*`, `* as ns`, `{ x, y }`, `type { x }`)
	/\bexport\s+(?:\*(?:\s+as\s+\w+)?|(?:type\s+)?\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
	// require('...')
	/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Stat a path, returning `null` for ENOENT instead of throwing. Other
 * errors (EACCES, EIO, …) propagate so callers see real fs problems.
 */
async function statOrNull(p: string): Promise<{ isFile: boolean; isDirectory: boolean } | null> {
	try {
		const stat = await fs.stat(p);
		return { isFile: stat.isFile(), isDirectory: stat.isDirectory() };
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

/**
 * Resolve a relative or absolute import specifier to a TS/JS file path.
 * Returns null for bare specifiers (npm packages, scoped packages) or
 * unresolvable paths.
 */
async function resolveRelativeSpec(specifier: string, fromFile: string): Promise<string | null> {
	if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) return null;

	const fromDir = path.dirname(fromFile);
	const base = path.isAbsolute(specifier) ? specifier : path.resolve(fromDir, specifier);

	// Probe the base path once: file with an extension we recognise wins
	// outright, directory advances to index-resolution, ENOENT triggers
	// extension probing.
	const baseStat = await statOrNull(base);
	if (baseStat?.isFile && TS_JS_EXTENSIONS.has(path.extname(base))) return base;

	// Try extension completions: ./foo → ./foo.ts, ./foo.tsx, ...
	for (const ext of RESOLUTION_EXTENSIONS) {
		const candidate = base + ext;
		if (await Bun.file(candidate).exists()) return candidate;
	}

	// Directory imports: ./foo/ → ./foo/index.ts
	if (baseStat?.isDirectory) {
		for (const ext of RESOLUTION_EXTENSIONS) {
			const candidate = path.join(base, `index${ext}`);
			if (await Bun.file(candidate).exists()) return candidate;
		}
	}

	// Specifier may resolve via tsconfig path mappings or node_modules — out
	// of scope for this single-hop scanner.
	return null;
}

/**
 * Workspace-package metadata used to widen importer scans beyond
 * relative-path consumers. A workspace package is any directory with a
 * `package.json` whose `name` field is set.
 */
export interface WorkspacePackageInfo {
	/** Package name from `package.json` (e.g. `"@oh-my-pi/pi-utils"`). */
	name: string;
	/** Absolute path to the directory containing `package.json`. */
	root: string;
	/**
	 * Absolute path to the conventional source root used for subpath
	 * resolution. `<root>/src` if it exists, otherwise `<root>` itself.
	 */
	srcRoot: string;
	/**
	 * Absolute path to the barrel entry (`<srcRoot>/index.{ts,tsx,...}` if
	 * present). May be `null` when the package has no obvious barrel — in
	 * that case bare-alias importers are considered unreachable.
	 */
	barrel: string | null;
}

/**
 * Walk up from `targetFile` looking for the nearest `package.json` with a
 * `name` field. Stops at filesystem root. The walk is bounded — never
 * crosses outside the supplied `cwd` because workspace alias resolution is
 * only meaningful inside the active workspace. Returns `null` for files
 * outside any package (e.g. ad-hoc scripts at the workspace root).
 */
export async function findPackageForFile(targetFile: string, cwd: string): Promise<WorkspacePackageInfo | null> {
	const targetAbs = path.resolve(targetFile);
	const cwdAbs = path.resolve(cwd);

	let dir = path.dirname(targetAbs);
	while (dir.length > 0 && dir !== path.parse(dir).root) {
		// Don't escape the workspace.
		const rel = path.relative(cwdAbs, dir);
		if (rel.startsWith("..") || path.isAbsolute(rel)) return null;

		const pkgPath = path.join(dir, "package.json");
		let pkgText: string | null = null;
		try {
			pkgText = await Bun.file(pkgPath).text();
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (pkgText !== null) {
			let parsed: { name?: unknown } | null = null;
			try {
				parsed = JSON.parse(pkgText) as { name?: unknown };
			} catch {
				// Malformed package.json — keep walking upward.
			}
			if (parsed && typeof parsed.name === "string" && parsed.name.length > 0) {
				const root = dir;
				const srcCandidate = path.join(root, "src");
				const srcStat = await statOrNull(srcCandidate);
				const srcRoot = srcStat?.isDirectory ? srcCandidate : root;
				let barrel: string | null = null;
				for (const ext of RESOLUTION_EXTENSIONS) {
					const candidate = path.join(srcRoot, `index${ext}`);
					if (await Bun.file(candidate).exists()) {
						barrel = candidate;
						break;
					}
				}
				return { name: parsed.name, root, srcRoot, barrel };
			}
		}
		dir = path.dirname(dir);
	}
	return null;
}

/** Match re-export specifiers in a barrel file. */
const REEXPORT_PATTERNS: RegExp[] = [
	/\bexport\s+(?:\*(?:\s+as\s+\w+)?|(?:type\s+)?\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
];

/**
 * Walk a barrel file (and inner barrels it re-exports) looking for any
 * re-export that resolves to `targetAbs`. Returns true on first match.
 *
 * `depth` caps recursion through inner barrels (`<dir>/index.ts`). Direct
 * file re-exports cost one hop; descending through `export * from "./sub"`
 * where `./sub/index.ts` itself contains another re-export costs another.
 *
 * `seen` guards against barrel cycles (`a/index.ts ⇄ b/index.ts`) and
 * memoises within a single walk so the same barrel is never read twice.
 */
async function isReachableFromBarrel(
	barrelPath: string,
	targetAbs: string,
	depth: number,
	seen: Set<string> = new Set(),
): Promise<boolean> {
	if (depth <= 0) return false;
	if (seen.has(barrelPath)) return false;
	seen.add(barrelPath);

	let content: string;
	try {
		content = await fs.readFile(barrelPath, "utf8");
	} catch {
		return false;
	}
	for (const regex of REEXPORT_PATTERNS) {
		regex.lastIndex = 0;
		let m: RegExpExecArray | null;
		// biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex.exec loop
		while ((m = regex.exec(content)) !== null) {
			const spec = m[1];
			if (!spec) continue;
			const resolved = await resolveRelativeSpec(spec, barrelPath);
			if (!resolved) continue;
			const resolvedAbs = path.resolve(resolved);
			if (resolvedAbs === targetAbs) return true;
			// Inner barrel: `export * from "./sub"` where sub/index.ts exists.
			if (path.basename(resolvedAbs).startsWith("index.")) {
				if (await isReachableFromBarrel(resolvedAbs, targetAbs, depth - 1, seen)) return true;
			}
		}
	}
	return false;
}

/**
 * Resolve a workspace-package alias specifier (`pkg` or `pkg/<rel>`) to
 * an absolute file path under the package's `srcRoot`. Returns null when
 * the specifier doesn't begin with the package name or can't be resolved.
 *
 * Bare specifiers (`pkg`) are routed through the barrel.
 * Subpath specifiers (`pkg/<rel>`) bypass the barrel and resolve directly.
 */
async function resolvePackageAliasSpec(specifier: string, pkg: WorkspacePackageInfo): Promise<string | null> {
	if (specifier === pkg.name) {
		return pkg.barrel;
	}
	const prefix = `${pkg.name}/`;
	if (!specifier.startsWith(prefix)) return null;
	const subpath = specifier.slice(prefix.length);
	if (subpath.length === 0) return null;
	// `pkg/foo` → `<srcRoot>/foo` with extension probing
	const base = path.join(pkg.srcRoot, subpath);

	// Direct file (specifier carried an explicit .ts/.js extension)
	if (TS_JS_EXTENSIONS.has(path.extname(base))) {
		const baseStat = await statOrNull(base);
		if (baseStat?.isFile) return base;
		// Some packages map `pkg/<X>.js` → `<srcRoot>/<X>.ts` (publish-time).
		const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, "");
		for (const ext of RESOLUTION_EXTENSIONS) {
			const candidate = stripped + ext;
			if (await Bun.file(candidate).exists()) return candidate;
		}
	}

	// Bare subpath: try extensions then directory-index.
	for (const ext of RESOLUTION_EXTENSIONS) {
		const candidate = base + ext;
		if (await Bun.file(candidate).exists()) return candidate;
	}
	const baseStat = await statOrNull(base);
	if (baseStat?.isDirectory) {
		for (const ext of RESOLUTION_EXTENSIONS) {
			const candidate = path.join(base, `index${ext}`);
			if (await Bun.file(candidate).exists()) return candidate;
		}
	}
	return null;
}

export interface FindImportersOptions {
	/** Cap the number of importer files returned. Default 10. */
	maxImporters?: number;
	/** Cap the grep candidate set before per-file parsing. Default 500. */
	maxCandidates?: number;
	/**
	 * When true (default), also resolve workspace-package alias importers —
	 * files that import via `from "<pkg>"` or `from "<pkg>/<rel>"` rather
	 * than a relative path. Disable if a caller specifically wants the
	 * relative-only set (e.g. intra-package consumer audits).
	 */
	resolvePackageAliases?: boolean;
	signal?: AbortSignal;
}

/**
 * Find TS/JS files that import `targetFile`. Returns absolute paths.
 *
 * Returns an empty array when:
 *   - target isn't a TS/JS file (extensions outside the supported set)
 *   - grep finds no candidates
 *   - no candidate's resolved imports match the target
 *
 * Bounds: `maxCandidates` caps grep matches before parsing; `maxImporters`
 * caps the returned set after resolution. Defaults are tuned for typical
 * single-edit blast-radius checks; widen for full-workspace audits.
 *
 * Workspace-package aliases (`@scope/pkg`, `pkg/<rel>`) are resolved by
 * default — see {@link FindImportersOptions.resolvePackageAliases} — by
 * walking up to the nearest `package.json`, reading its `name`, and
 * checking barrel reachability before searching for that alias.
 *
 * Aborts promptly when `options.signal` fires: every async fs probe
 * yields, and the per-candidate loop throws via `signal.throwIfAborted()`
 * before reading the next file. The caller is expected to swallow the
 * abort (the writethrough does this).
 */
export async function findTsJsImporters(
	targetFile: string,
	cwd: string,
	options: FindImportersOptions = {},
): Promise<string[]> {
	const targetExt = path.extname(targetFile);
	if (!TS_JS_EXTENSIONS.has(targetExt)) return [];

	const targetAbs = path.resolve(targetFile);
	const fileBase = path.basename(targetFile, targetExt);
	// When target is `index.{ext}`, importers reference the parent directory
	// (e.g. `./lib`), not the literal "index" — grep for the directory name
	// instead. The per-file resolver still verifies via directory-import
	// resolution.
	const searchName = fileBase === "index" ? path.basename(path.dirname(targetAbs)) : fileBase;
	const escapedName = escapeRegex(searchName);

	// Match the search name inside quoted strings. False positives (e.g. a
	// string literal "util" outside an import) are filtered by the per-file
	// import parser below.
	const namePattern = `['"][^'"]*\\b${escapedName}\\b[^'"]*['"]`;

	// Optional second pass for workspace-package alias importers. Built only
	// when the target lives in a named workspace package and the option is
	// enabled.
	const aliasEnabled = options.resolvePackageAliases !== false;
	const pkgInfo = aliasEnabled ? await findPackageForFile(targetAbs, cwd) : null;
	options.signal?.throwIfAborted();

	// Pre-compute the two ways an alias importer can hit the target:
	//   1. direct subpath alias (`pkg/<rel-from-srcRoot>` resolves to target)
	//   2. bare alias via the barrel re-exporting the target (≤ 2 hops)
	// Captured booleans replace per-candidate `isReachableFromBarrel` calls
	// below, which previously reread+rewalked the barrel for every bare
	// `from "<pkg>"` hit in every candidate file.
	const directAliasReachesTarget =
		pkgInfo !== null &&
		(await resolvePackageAliasSpec(
			`${pkgInfo.name}/${path.relative(pkgInfo.srcRoot, targetAbs).replace(/\\/g, "/")}`,
			pkgInfo,
		)) === targetAbs;
	options.signal?.throwIfAborted();
	const barrelReachesTarget =
		pkgInfo !== null &&
		pkgInfo.barrel !== null &&
		(await isReachableFromBarrel(pkgInfo.barrel, targetAbs, MAX_BARREL_HOPS));
	options.signal?.throwIfAborted();
	const aliasGrepNeeded = directAliasReachesTarget || barrelReachesTarget;

	const maxCandidates = options.maxCandidates ?? 500;
	const grepOpts = {
		path: cwd,
		glob: TS_JS_GLOB,
		gitignore: true,
		hidden: false,
		cache: false,
		mode: GrepOutputMode.FilesWithMatches,
		maxCount: maxCandidates,
		signal: options.signal,
	} as const;

	const grepResults = await Promise.all([
		grep({ pattern: namePattern, ...grepOpts }, undefined),
		aliasGrepNeeded && pkgInfo
			? grep({ pattern: `['"]${escapeRegex(pkgInfo.name)}(?:/[^'"]+)?['"]`, ...grepOpts }, undefined)
			: Promise.resolve({ matches: [] as { path: string }[] }),
	]);

	const candidatePaths = new Set<string>();
	for (const result of grepResults) {
		for (const match of result.matches) {
			const abs = path.isAbsolute(match.path) ? match.path : path.resolve(cwd, match.path);
			if (path.resolve(abs) === targetAbs) continue;
			candidatePaths.add(abs);
		}
	}

	const importers: string[] = [];
	const importerLimit = options.maxImporters ?? 10;

	for (const candidatePath of candidatePaths) {
		if (importers.length >= importerLimit) break;
		// Yield to the event loop and bail fast on abort. Without this the
		// loop blocks the writethrough's timeout signal even though every
		// inner fs op is async.
		options.signal?.throwIfAborted();

		let content: string;
		try {
			content = await Bun.file(candidatePath).text();
		} catch {
			continue;
		}

		let matched = false;
		for (const regex of IMPORT_PATTERNS) {
			regex.lastIndex = 0;
			let m: RegExpExecArray | null;
			// biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex.exec loop
			while ((m = regex.exec(content)) !== null) {
				const specifier = m[1];
				if (!specifier) continue;

				// Try relative resolution first (cheapest, covers most cases).
				const relResolved = await resolveRelativeSpec(specifier, candidatePath);
				if (relResolved && path.resolve(relResolved) === targetAbs) {
					matched = true;
					break;
				}

				// Try workspace-alias resolution if applicable.
				if (pkgInfo) {
					const aliasResolved = await resolvePackageAliasSpec(specifier, pkgInfo);
					if (aliasResolved && path.resolve(aliasResolved) === targetAbs) {
						matched = true;
						break;
					}
					// Bare specifier matches a barrel that re-exports the target.
					// Uses the captured boolean — no per-candidate barrel rewalk.
					if (specifier === pkgInfo.name && barrelReachesTarget) {
						matched = true;
						break;
					}
				}
			}
			if (matched) break;
		}

		if (matched) {
			importers.push(candidatePath);
		}
	}

	return importers;
}
