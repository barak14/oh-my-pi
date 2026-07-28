/**
 * Native filesystem host capability (Electron main / Node).
 *
 * Directory listing, the flat fuzzy-open index, and ranked fuzzy search run
 * through the `@oh-my-pi/pi-natives` Rust walker (ripgrep's `ignore` engine):
 * gitignore-aware, `.git`/`node_modules`/build outputs always skipped, and the
 * fuzzy walk is cached (invalidated on writes and watch events). File read/write
 * stay on `node:fs` for byte-exact control and the mtime write precondition.
 * Every path is routed through {@link resolveInside} so a client can never read
 * or write outside its workspace root. This is the local implementation of the
 * `fs` host capability; a future remote workspace swaps a sidecar-backed impl
 * behind the same shapes.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	FileType,
	type FuzzyFindMatch,
	fuzzyFind,
	type GlobMatch,
	invalidateFsScanCache,
	listWorkspace,
} from "@oh-my-pi/pi-natives";
import { imageMimeForPath } from "./media";
import { resolveInside } from "./paths";
import { getExcludes, makeExcluder } from "./vscode-excludes";

/** Truncation guard: files larger than this are returned partial. */
export const MAX_READ_BYTES = 2_000_000;

/** Truncation guard for inline media preview: images larger than this are refused. */
const MAX_MEDIA_BYTES = 25_000_000;

/** Effective-unlimited depth for the flat fuzzy-open index scan. */
const INDEX_MAX_DEPTH = 64;

/** Default cap on fuzzy-open matches returned to the palette. */
const FUZZY_MAX_RESULTS = 100;

type FsEntryKind = "file" | "dir" | "symlink" | "other";

/** One entry in a single directory level. */
export interface FsEntry {
	name: string;
	kind: FsEntryKind;
	/** Bytes, for regular files only. */
	size?: number;
	/** Modification time, epoch ms. */
	mtime?: number;
}

/** File content plus the mtime callers echo back as a write precondition. */
export interface FsFile {
	content: string;
	/** Modification time, epoch ms — pass back as `ifMtime` on save. */
	mtime: number;
	/** True when the file exceeded {@link MAX_READ_BYTES} and was cut. */
	truncated: boolean;
}

/** Result of a successful {@link write}. */
export interface WriteResult {
	/** New modification time, epoch ms. */
	mtime: number;
}

/** An image file returned as a data URL for inline preview. */
export interface MediaFile {
	/** `data:<mime>;base64,…` URL; empty when {@link MediaFile.tooLarge}. */
	dataUrl: string;
	mime: string;
	/** File size in bytes. */
	size: number;
	/** True when the file exceeded {@link MAX_MEDIA_BYTES} and was not read. */
	tooLarge: boolean;
}

/** One ranked fuzzy-open match. */
export interface FuzzyMatch {
	/** Forward-slashed path relative to the workspace root. */
	path: string;
	isDirectory: boolean;
	/** Match quality; higher is better. */
	score: number;
}

/** Thrown by {@link write} when the on-disk mtime no longer matches `ifMtime`. */
export class MtimeConflictError extends Error {
	constructor(readonly currentMtime: number) {
		super("file changed on disk since last read");
		this.name = "MtimeConflictError";
	}
}

/**
 * Thrown when a tree mutation is refused for a client-fixable reason (the target
 * already exists, or the workspace root itself is the target). The `code` is what
 * the workspace socket maps onto the `invalid_request` error code.
 */
export class InvalidMutationError extends Error {
	readonly code = "invalid_request";

	constructor(message: string) {
		super(message);
		this.name = "InvalidMutationError";
	}
}

/** Map the native {@link FileType} enum onto the renderer-facing entry kind. */
function fileTypeToKind(fileType: FileType): FsEntryKind {
	switch (fileType) {
		case FileType.File:
			return "file";
		case FileType.Dir:
			return "dir";
		case FileType.Symlink:
			return "symlink";
		default:
			return "other";
	}
}

/**
 * One directory level, directories first then files, each alphabetical. Backed
 * by the native workspace scan: gitignore-aware, with `.git`/`node_modules` and
 * build outputs (`dist`/`build`/`.next`) never listed. Dotfiles listed when
 * `showHidden`. `showIgnored` additionally lifts the gitignore and vendor-dir
 * pruning, so a client can deliberately walk into `node_modules` (`.git` stays
 * pruned either way); it is per-listing and lazy — only the directory actually
 * expanded is enumerated, which is why the whole-tree {@link index} and search
 * scans below never take it. VS Code `files.exclude` globs are always applied
 * (they hide project files by intent, independent of both toggles).
 */
export async function list(root: string, relative: string, showHidden = true, showIgnored = false): Promise<FsEntry[]> {
	const dir = resolveInside(root, relative || ".");
	const { entries } = await listWorkspace({
		path: dir,
		maxDepth: 1,
		hidden: showHidden,
		gitignore: !showIgnored,
		skipVendorDirs: !showIgnored,
	});
	const mapped = entries.map(
		(entry: GlobMatch): FsEntry => ({
			name: entry.path.split("/").at(-1) ?? entry.path,
			kind: fileTypeToKind(entry.fileType),
			size: entry.fileType === FileType.File ? entry.size : undefined,
			mtime: entry.mtime,
		}),
	);
	mapped.sort((a, b) => {
		if (a.kind !== b.kind) {
			if (a.kind === "dir") return -1;
			if (b.kind === "dir") return 1;
		}
		return a.name.localeCompare(b.name);
	});
	const excluder = makeExcluder((await getExcludes(root)).files);
	const base = relative && relative !== "." ? relative : "";
	return mapped.filter(entry => !excluder(base ? `${base}/${entry.name}` : entry.name));
}

/** Read a file as UTF-8, capped at {@link MAX_READ_BYTES}, with its mtime. */
export async function read(root: string, relative: string): Promise<FsFile> {
	const file = resolveInside(root, relative);
	const stat = await fs.stat(file);
	const truncated = stat.size > MAX_READ_BYTES;
	const length = Math.min(stat.size, MAX_READ_BYTES);
	const handle = await fs.open(file, "r");
	try {
		const buffer = Buffer.alloc(length);
		if (length > 0) await handle.read(buffer, 0, length, 0);
		return { content: buffer.toString("utf8"), mtime: stat.mtimeMs, truncated };
	} finally {
		await handle.close();
	}
}

/** Read an image as a base64 data URL for inline preview, capped at {@link MAX_MEDIA_BYTES}. */
export async function readMedia(root: string, relative: string): Promise<MediaFile> {
	const file = resolveInside(root, relative);
	const mime = imageMimeForPath(relative) ?? "application/octet-stream";
	const stat = await fs.stat(file);
	if (stat.size > MAX_MEDIA_BYTES) return { dataUrl: "", mime, size: stat.size, tooLarge: true };
	const bytes = await fs.readFile(file);
	return { dataUrl: `data:${mime};base64,${bytes.toString("base64")}`, mime, size: stat.size, tooLarge: false };
}

/**
 * Write a file. When `ifMtime` is provided and the on-disk mtime differs, throw
 * {@link MtimeConflictError} instead of clobbering (last-writer-wins with a
 * stale-mtime guard). Parent directories are created as needed. Invalidates the
 * shared native scan cache so the fuzzy index reflects the write immediately.
 */
export async function write(root: string, relative: string, content: string, ifMtime?: number): Promise<WriteResult> {
	const file = resolveInside(root, relative);
	if (ifMtime !== undefined) {
		const stat = await fs.stat(file).catch(() => null);
		if (stat && Math.floor(stat.mtimeMs) !== Math.floor(ifMtime)) {
			throw new MtimeConflictError(stat.mtimeMs);
		}
	}
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content, "utf8");
	invalidateFsScanCache(file);
	const stat = await fs.stat(file);
	return { mtime: stat.mtimeMs };
}

/**
 * Resolve a mutation target inside `root` and refuse the root itself: creating,
 * renaming, copying or deleting the workspace directory is never a tree edit the
 * explorer should be able to ask for.
 */
function resolveMutable(root: string, relative: string): string {
	const resolved = resolveInside(root, relative);
	if (resolved === path.resolve(root)) throw new InvalidMutationError("cannot modify the workspace root");
	return resolved;
}

async function assertAbsent(target: string, relative: string): Promise<void> {
	const existing = await fs.lstat(target).catch(() => null);
	if (existing) throw new InvalidMutationError(`already exists: ${relative}`);
}

/**
 * Create an empty file or a directory, making missing parents. An existing path
 * is refused rather than truncated, so collision naming stays a client decision.
 */
export async function create(root: string, relative: string, kind: "file" | "dir"): Promise<void> {
	const target = resolveMutable(root, relative);
	await assertAbsent(target, relative);
	await fs.mkdir(path.dirname(target), { recursive: true });
	if (kind === "dir") await fs.mkdir(target);
	// `wx` keeps the existence check honest across the await above.
	else await fs.writeFile(target, "", { encoding: "utf8", flag: "wx" });
	invalidateFsScanCache(target);
}

/** Move or rename inside the workspace. `to` is never overwritten. */
export async function rename(root: string, from: string, to: string): Promise<void> {
	const source = resolveMutable(root, from);
	const target = resolveMutable(root, to);
	if (source === target) return;
	if (target.startsWith(`${source}${path.sep}`)) {
		throw new InvalidMutationError(`cannot move ${from} into itself`);
	}
	await assertAbsent(target, to);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await fs.rename(source, target);
	invalidateFsScanCache(source);
	invalidateFsScanCache(target);
}

/** Recursively copy inside the workspace. `to` is never overwritten. */
export async function copy(root: string, from: string, to: string): Promise<void> {
	const source = resolveMutable(root, from);
	const target = resolveMutable(root, to);
	if (source === target || target.startsWith(`${source}${path.sep}`)) {
		throw new InvalidMutationError(`cannot copy ${from} into itself`);
	}
	await assertAbsent(target, to);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await fs.cp(source, target, { recursive: true, errorOnExist: true, force: false });
	invalidateFsScanCache(target);
}

/** Permanently delete a file or directory (recursive). */
export async function remove(root: string, relative: string): Promise<void> {
	const target = resolveMutable(root, relative);
	const existing = await fs.lstat(target).catch(() => null);
	if (!existing) {
		const error = new Error(`no such file: ${relative}`);
		Object.assign(error, { code: "ENOENT" });
		throw error;
	}
	await fs.rm(target, { recursive: true, force: true });
	invalidateFsScanCache(target);
}

/**
 * Flat, forward-slashed relative file list for fuzzy open. A gitignore-aware
 * native workspace scan; `.git`/`node_modules` and build outputs are excluded,
 * plus VS Code `files.exclude` globs.
 */
export async function index(root: string): Promise<string[]> {
	const scanRoot = path.resolve(root);
	const { entries } = await listWorkspace({
		path: scanRoot,
		maxDepth: INDEX_MAX_DEPTH,
		hidden: true,
		gitignore: true,
	});
	const excluder = makeExcluder((await getExcludes(root)).files);
	return entries
		.filter((entry: GlobMatch) => entry.fileType === FileType.File && !excluder(entry.path))
		.map((entry: GlobMatch) => entry.path)
		.sort();
}

/**
 * Ranked fuzzy file-path search for the command palette and `@`-mentions. The
 * native matcher walks and scores in one pass; the walk is cached (invalidated
 * on writes and watch events) so interactive typing reuses it. VS Code
 * `files.exclude` matches are dropped; the native cap is widened first so the
 * post-filter still returns a full page.
 */
export async function fuzzy(root: string, query: string, maxResults = FUZZY_MAX_RESULTS): Promise<FuzzyMatch[]> {
	const scanRoot = path.resolve(root);
	const excluder = makeExcluder((await getExcludes(root)).files);
	const { matches } = await fuzzyFind({
		query,
		path: scanRoot,
		hidden: true,
		gitignore: true,
		cache: true,
		maxResults: Math.min(maxResults * 4, 1000),
	});
	return matches
		.filter((match: FuzzyFindMatch) => !excluder(match.path))
		.slice(0, maxResults)
		.map(
			(match: FuzzyFindMatch): FuzzyMatch => ({
				path: match.path,
				isDirectory: match.isDirectory,
				score: match.score,
			}),
		);
}
