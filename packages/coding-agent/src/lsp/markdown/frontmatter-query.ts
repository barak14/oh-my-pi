/**
 * frontmatter_query — walk markdown files, parse YAML frontmatter, filter
 * by type/name/field, and return `{name, description, file, type}` per match.
 *
 * Pure module — no LSP dependency. Builds on `parseFrontmatter` shipped in
 * `./parse`.
 */

import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileType, glob } from "@oh-my-pi/pi-natives";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { parseFrontmatter } from "./parse";

/** Soft cap on number of files visited per query. */
export const DEFAULT_FRONTMATTER_QUERY_CAP = 5000;

/** Maximum walk depth when falling back to manual recursion (symlink loops). */
const MAX_WALK_DEPTH = 20;

/** File-size threshold above which a debug log is emitted (1MB). */
const LARGE_FILE_BYTES = 1024 * 1024;

/** Directories the manual fallback walker refuses to descend into. */
const SKIP_DIRS: ReadonlySet<string> = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"target",
	".next",
	".omp",
	".iolaus",
]);

const MARKDOWN_EXTS: ReadonlySet<string> = new Set([".md", ".markdown"]);

export interface FrontmatterQueryOptions {
	/**
	 * Workspace-relative or absolute path. Defaults to `cwd`. Can be a directory
	 * (walks recursively) or a single `.md` / `.markdown` file.
	 */
	path?: string;
	/** Filter by the `type` frontmatter field exact-match. */
	type?: string;
	/** Filter by the `name` frontmatter field — substring, case-insensitive. */
	name?: string;
	/** Return only files where this frontmatter field is present. */
	field?: string;
	/**
	 * Soft cap on files visited. Defaults to {@link DEFAULT_FRONTMATTER_QUERY_CAP}.
	 *
	 * @internal exposed for tests; production callers should rely on the default.
	 */
	cap?: number;
}

export interface FrontmatterMatch {
	/** Absolute file path. */
	file: string;
	/** Frontmatter `name` field, else basename without extension. */
	name: string;
	/** Frontmatter `description` field (or `desc`), else `null`. */
	description: string | null;
	/** Frontmatter `type` field, else `null`. */
	type: string | null;
}

export interface FrontmatterQueryResult {
	matches: FrontmatterMatch[];
	/** Number of `.md` / `.markdown` files actually visited (parsed or attempted). */
	scanned: number;
	/** True when scanning halted at the soft cap. */
	truncated: boolean;
}

/**
 * Walk markdown files under `opts.path` (defaulting to `cwd`), parse YAML
 * frontmatter, apply filters, and return matches. Files without any
 * frontmatter are excluded. Errors reading individual files are swallowed.
 */
export async function frontmatterQuery(cwd: string, opts: FrontmatterQueryOptions): Promise<FrontmatterQueryResult> {
	const cap = opts.cap ?? DEFAULT_FRONTMATTER_QUERY_CAP;
	const root = opts.path ? (path.isAbsolute(opts.path) ? opts.path : path.resolve(cwd, opts.path)) : cwd;

	const enumeration = await collectMarkdownFiles(root, cap);
	const matches: FrontmatterMatch[] = [];

	for (const file of enumeration.files) {
		const fm = await readFrontmatter(file);
		if (!fm) continue;

		if (opts.type !== undefined && fm.type !== opts.type) continue;
		if (opts.name !== undefined) {
			const nameField = typeof fm.raw.name === "string" ? fm.raw.name : null;
			if (!nameField?.toLowerCase().includes(opts.name.toLowerCase())) continue;
		}
		if (opts.field !== undefined && fm.raw[opts.field] === undefined) continue;

		const ext = path.extname(file);
		const baseName = path.basename(file, ext);
		const nameField = typeof fm.raw.name === "string" ? fm.raw.name : null;
		const descField =
			typeof fm.raw.description === "string"
				? fm.raw.description
				: typeof fm.raw.desc === "string"
					? fm.raw.desc
					: null;

		matches.push({
			file,
			name: nameField ?? baseName,
			description: descField,
			type: fm.type,
		});
	}

	return {
		matches,
		scanned: enumeration.scanned,
		truncated: enumeration.truncated,
	};
}

interface ParsedFrontmatterFile {
	raw: Record<string, unknown>;
	type: string | null;
}

async function readFrontmatter(file: string): Promise<ParsedFrontmatterFile | null> {
	let content: string;
	try {
		const f = Bun.file(file);
		const size = f.size;
		if (size > LARGE_FILE_BYTES) {
			logger.debug("frontmatter_query: large markdown file", { file, size });
		}
		content = await f.text();
	} catch (err) {
		if (!isEnoent(err)) {
			logger.debug("frontmatter_query: read failed", { file, err: String(err) });
		}
		return null;
	}

	if (!content.trimStart().startsWith("---")) return null;

	const { frontmatter } = parseFrontmatter(content);
	if (Object.keys(frontmatter).length === 0) return null;

	const typeField = typeof frontmatter.type === "string" ? frontmatter.type : null;
	return { raw: frontmatter, type: typeField };
}

interface EnumerationResult {
	files: string[];
	scanned: number;
	truncated: boolean;
}

async function collectMarkdownFiles(root: string, cap: number): Promise<EnumerationResult> {
	let stat: Stats;
	try {
		stat = await fs.stat(root);
	} catch (err) {
		if (!isEnoent(err)) {
			logger.debug("frontmatter_query: stat failed", { root, err: String(err) });
		}
		return { files: [], scanned: 0, truncated: false };
	}

	if (stat.isFile()) {
		const ext = path.extname(root).toLowerCase();
		if (!MARKDOWN_EXTS.has(ext)) return { files: [], scanned: 0, truncated: false };
		return { files: [root], scanned: 1, truncated: false };
	}

	if (!stat.isDirectory()) return { files: [], scanned: 0, truncated: false };

	// Try gitignore-aware native glob first.
	try {
		const md = await glob({
			pattern: "**/*.md",
			path: root,
			fileType: FileType.File,
			recursive: true,
			gitignore: true,
			hidden: false,
			cache: true,
		});
		const markdown = await glob({
			pattern: "**/*.markdown",
			path: root,
			fileType: FileType.File,
			recursive: true,
			gitignore: true,
			hidden: false,
			cache: true,
		});
		const seen = new Set<string>();
		const files: string[] = [];
		const merge = (rel: string): boolean => {
			const segments = rel.split(/[\\/]/);
			if (segments.some(s => SKIP_DIRS.has(s))) return true;
			const abs = path.isAbsolute(rel) ? rel : path.resolve(root, rel);
			if (seen.has(abs)) return true;
			seen.add(abs);
			files.push(abs);
			return files.length < cap;
		};
		let truncated = false;
		for (const m of md.matches) {
			if (!merge(m.path)) {
				truncated = true;
				break;
			}
		}
		if (!truncated) {
			for (const m of markdown.matches) {
				if (!merge(m.path)) {
					truncated = true;
					break;
				}
			}
		}
		return { files, scanned: files.length, truncated };
	} catch (err) {
		logger.debug("frontmatter_query: glob failed, falling back to manual walk", { root, err: String(err) });
	}

	return manualWalk(root, cap);
}

async function manualWalk(root: string, cap: number): Promise<EnumerationResult> {
	const files: string[] = [];
	const visited = new Set<string>();
	let truncated = false;

	const walk = async (dir: string, depth: number): Promise<void> => {
		if (truncated || depth > MAX_WALK_DEPTH) return;
		let real: string;
		try {
			real = await fs.realpath(dir);
		} catch {
			return;
		}
		if (visited.has(real)) return;
		visited.add(real);

		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			if (truncated) return;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				if (entry.name.startsWith(".") && entry.name !== ".claude") continue;
				await walk(full, depth + 1);
			} else if (entry.isSymbolicLink()) {
				try {
					const sub = await fs.stat(full);
					if (sub.isDirectory()) await walk(full, depth + 1);
					else if (sub.isFile() && MARKDOWN_EXTS.has(path.extname(entry.name).toLowerCase())) {
						files.push(full);
						if (files.length >= cap) {
							truncated = true;
							return;
						}
					}
				} catch {
					// dangling symlink — skip
				}
			} else if (entry.isFile() && MARKDOWN_EXTS.has(path.extname(entry.name).toLowerCase())) {
				files.push(full);
				if (files.length >= cap) {
					truncated = true;
					return;
				}
			}
		}
	};

	await walk(root, 0);
	return { files, scanned: files.length, truncated };
}
