/**
 * Native git host capability (Electron main / Node).
 *
 * Shells out to `git` directly (no sidecar endpoint), mirroring the repo's
 * "server shells out to git" convention. Three diff scopes match the Review pane:
 * `worktree` (uncommitted vs HEAD), `staged` (index vs HEAD), and `branch`
 * (working tree vs merge-base with the default branch).
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { imageMimeForPath } from "./media";

const execFileAsync = promisify(execFile);

/** Max bytes captured from a single git invocation (large diffs). */
const MAX_GIT_BUFFER = 128 * 1024 * 1024;
/** Network git operations may legitimately take several minutes. */
const NETWORK_TIMEOUT_MS = 5 * 60 * 1000;

export type GitDiffMode = "worktree" | "staged" | "branch" | "unstaged";

class InvalidGitRequestError extends Error {
	readonly code = "invalid_request";

	constructor(message: string) {
		super(message);
		this.name = "InvalidGitRequestError";
	}
}

function assertNonEmptyPaths(paths: string[]): void {
	if (paths.length === 0) throw new InvalidGitRequestError("paths must not be empty");
}

/** One porcelain status entry: `index`/`worktree` are the two status columns. */
interface GitStatusEntry {
	path: string;
	index: string;
	worktree: string;
}

/** Working-tree status: current branch plus changed paths. */
export interface GitStatus {
	/** Whether `cwd` is inside a git work tree at all. */
	isRepo: boolean;
	branch: string | null;
	entries: GitStatusEntry[];
}

/** Per-file add/delete counts for the changed-file list. */
export interface DiffFile {
	path: string;
	additions: number;
	deletions: number;
}

function streamText(value: unknown): string {
	if (typeof value === "string") return value.trim();
	return Buffer.isBuffer(value) ? value.toString().trim() : "";
}

async function git(cwd: string, args: string[], timeout?: number): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: MAX_GIT_BUFFER, timeout });
		return stdout;
	} catch (error) {
		if (error && typeof error === "object") {
			// git explains most failures on stderr, but some (notably `commit` with
			// an empty index, and hook rejections) write only to stdout — without
			// that fallback the caller sees execFile's bare "Command failed".
			const message =
				streamText("stderr" in error ? error.stderr : null) || streamText("stdout" in error ? error.stdout : null);
			if (message) throw new Error(message);
		}
		throw error;
	}
}

/** Capture a git invocation's raw bytes (for binary blobs); null on failure. */
async function gitBuffer(cwd: string, args: string[]): Promise<Buffer | null> {
	try {
		const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: MAX_GIT_BUFFER, encoding: "buffer" });
		return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
	} catch {
		return null;
	}
}

async function tryGit(cwd: string, args: string[]): Promise<string> {
	try {
		return await git(cwd, args);
	} catch {
		return "";
	}
}

/** Parse NUL-delimited `--numstat -z` records without path quoting. */
function parseNumStat(raw: string): DiffFile[] {
	const files: DiffFile[] = [];
	for (const record of raw.split("\0")) {
		if (!record) continue;
		const firstTab = record.indexOf("\t");
		const secondTab = record.indexOf("\t", firstTab + 1);
		if (firstTab === -1 || secondTab === -1) continue;
		const added = record.slice(0, firstTab);
		const deleted = record.slice(firstTab + 1, secondTab);
		files.push({
			// `-` marks a binary file in numstat output.
			additions: added === "-" ? 0 : Number.parseInt(added, 10) || 0,
			deletions: deleted === "-" ? 0 : Number.parseInt(deleted, 10) || 0,
			path: record.slice(secondTab + 1),
		});
	}
	return files;
}

/** Default branch from remote HEAD refs; falls back to `main`. */
export async function defaultBranch(cwd: string): Promise<string> {
	for (const ref of ["origin/HEAD", "upstream/HEAD"]) {
		const resolved = (await tryGit(cwd, ["rev-parse", "--abbrev-ref", ref])).trim();
		if (resolved && resolved !== ref) return resolved;
	}
	return "main";
}

/** Merge-base of HEAD and the default branch; falls back to the branch ref. */
async function mergeBase(cwd: string): Promise<string> {
	const branch = await defaultBranch(cwd);
	const base = (await tryGit(cwd, ["merge-base", "HEAD", branch])).trim();
	return base || branch;
}

/**
 * `git status --porcelain` plus the current branch name. Returns
 * `{ isRepo: false }` when `cwd` is not inside a git work tree, rather than
 * letting `git` reject with a fatal "not a repository" error.
 */
export async function status(cwd: string): Promise<GitStatus> {
	const inside = (await tryGit(cwd, ["rev-parse", "--is-inside-work-tree"])).trim();
	if (inside !== "true") return { isRepo: false, branch: null, entries: [] };
	const [branchRaw, statusRaw] = await Promise.all([
		tryGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
		tryGit(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "--no-renames", "-z"]),
	]);
	const branch = branchRaw.trim() || null;
	const entries: GitStatusEntry[] = [];
	// `-z` NUL-separates records and disables path quoting, so filenames with
	// spaces/quotes/non-ASCII parse cleanly; `--no-renames` keeps every record a
	// single `XY <path>` field (a rename surfaces as delete + add).
	for (const record of statusRaw.split("\0")) {
		if (record.length < 4) continue;
		entries.push({ index: record[0], worktree: record[1], path: record.slice(3) });
	}
	return { isRepo: true, branch, entries };
}

/** Stage whole paths, recursively when a path names a directory. */
export async function stage(cwd: string, paths: string[]): Promise<void> {
	assertNonEmptyPaths(paths);
	await git(cwd, ["add", "--", ...paths]);
}

/** Unstage whole paths while preserving their working-tree contents. */
export async function unstage(cwd: string, paths: string[]): Promise<void> {
	assertNonEmptyPaths(paths);
	try {
		await git(cwd, ["restore", "--staged", "--", ...paths]);
	} catch (restoreError) {
		const [inside, head] = await Promise.all([
			tryGit(cwd, ["rev-parse", "--is-inside-work-tree"]),
			tryGit(cwd, ["rev-parse", "--verify", "HEAD"]),
		]);
		if (inside.trim() !== "true" || head.trim()) throw restoreError;
		await git(cwd, ["rm", "--cached", "--", ...paths]);
	}
}

/**
 * Apply a client-built unified diff to the index only (`git apply --cached`) —
 * hunk/line-level stage, or unstage with `reverse`. The working tree is never
 * touched. `git apply` itself rejects paths that escape the repository, and
 * `--cached` writes nothing outside `.git/index`.
 */
export async function applyPatch(cwd: string, patch: string, options: { reverse?: boolean } = {}): Promise<void> {
	if (patch.trim().length === 0) throw new InvalidGitRequestError("patch must not be empty");
	// The exec helper has no stdin plumbing; hand git the patch as a file.
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-patch-"));
	const file = path.join(dir, "staged.patch");
	try {
		// git rejects a patch whose final hunk line lacks a trailing newline.
		await fs.writeFile(file, patch.endsWith("\n") ? patch : `${patch}\n`, "utf8");
		const args = ["apply", "--cached", "--whitespace=nowarn"];
		if (options.reverse) args.push("--reverse");
		args.push(file);
		await git(cwd, args);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** Commit the index, optionally staging tracked changes or amending HEAD first. */
export async function commit(
	cwd: string,
	message: string,
	options: { all?: boolean; amend?: boolean } = {},
): Promise<{ sha: string }> {
	const args = ["commit"];
	if (options.all) args.push("-a");
	if (options.amend) args.push("--amend");
	args.push("-m", message);
	await git(cwd, args);
	const sha = (await git(cwd, ["rev-parse", "HEAD"])).trim();
	return { sha };
}

/**
 * Unified diff text for one scope, optionally scoped to a single path.
 *
 * `staged` is index vs HEAD, `unstaged` is worktree vs index (plain
 * `git diff`), otherwise the base ref is HEAD for `worktree` (uncommitted vs
 * HEAD) or the merge-base for `branch` (working tree vs the default branch's
 * fork point).
 */
export async function diff(cwd: string, mode: GitDiffMode, filePath?: string): Promise<string> {
	// `--no-ext-diff` ignores any user-configured external difftool, which could
	// otherwise rewrite or hang the machine-read output.
	const args = ["diff", "--no-ext-diff"];
	if (mode === "staged") args.push("--cached");
	else if (mode !== "unstaged") args.push(mode === "branch" ? await mergeBase(cwd) : "HEAD");
	if (filePath) args.push("--", filePath);
	return git(cwd, args);
}

/** Per-file add/delete counts for one scope (`git diff --numstat`). */
export async function diffStat(cwd: string, mode: GitDiffMode): Promise<DiffFile[]> {
	const args = ["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z"];
	if (mode === "staged") args.push("--cached");
	else if (mode !== "unstaged") args.push(mode === "branch" ? await mergeBase(cwd) : "HEAD");
	return parseNumStat(await git(cwd, args));
}

/** Both sides of a file's diff for the Monaco diff view. */
export interface FileVersions {
	/** Content at the diff base (HEAD or merge-base); empty when the file is new. */
	original: string;
	/** Current working-tree content; empty when the file was deleted. */
	modified: string;
	/**
	 * Present for image files: base64 data URLs for each side (null when that
	 * side is missing). The renderer shows an image diff instead of Monaco.
	 */
	image?: { original: string | null; modified: string | null; mime: string };
}

/** One commit returned by the topologically ordered graph log. */
export interface GitLogCommit {
	hash: string;
	parents: string[];
	author: string;
	email: string;
	/** Commit author date as Unix epoch milliseconds. */
	date: number;
	subject: string;
}

/** A branch, remote-tracking branch, or tag decorating a commit. */
export interface GitRef {
	name: string;
	kind: "branch" | "remote" | "tag";
	hash: string;
}

/** Filters and pagination for the native commit graph log. */
export interface GitLogOptions {
	maxCount: number;
	skip?: number;
	/** Explicit revisions to traverse; omitted preserves Git's HEAD default. */
	refs?: string[];
	/** Literal author names. Multiple values are ORed by Git. */
	authors?: string[];
	simplifyByDecoration?: boolean;
	/** Include remote-tracking tips in addition to HEAD when refs are omitted. */
	includeRemotes?: boolean;
	/**
	 * Add each stash's base commit (stash^1) as a traversal tip so a stash whose
	 * base is no longer reachable from any branch still appears in the graph
	 * (letting the client anchor the stash to it instead of orphaning it).
	 */
	includeStashes?: boolean;
	/** Traversal order; defaults to `topo` (stable lanes for the graph). */
	order?: "topo" | "date" | "author-date";
	/** Follow only the first parent of each merge. */
	firstParent?: boolean;
	/** Add reflog entries as tips, surfacing commits no ref reaches anymore. */
	reflog?: boolean;
}

const LOG_ORDER_FLAG: Record<NonNullable<GitLogOptions["order"]>, string> = {
	topo: "--topo-order",
	date: "--date-order",
	"author-date": "--author-date-order",
};

/** Parse the byte-safe record format emitted by {@link log}. */
export function parseLogRecords(raw: string): GitLogCommit[] {
	const commits: GitLogCommit[] = [];
	for (const record of raw.split("\0")) {
		if (!record) continue;
		const fields = record.split("\x1f");
		if (fields.length !== 6) continue;
		const [hash, parentList, author, email, epochSeconds, subject] = fields;
		const seconds = Number.parseInt(epochSeconds, 10);
		if (!hash || !Number.isFinite(seconds)) continue;
		commits.push({
			hash,
			parents: parentList ? parentList.split(" ").filter(Boolean) : [],
			author,
			email,
			date: seconds * 1000,
			subject,
		});
	}
	return commits;
}

function escapeGitRegexLiteral(value: string): string {
	return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** `stash^1` revisions for every stash entry (empty when none / not a repo). */
async function stashBaseRevs(cwd: string): Promise<string[]> {
	const raw = await tryGit(cwd, ["stash", "list", "--format=%H"]);
	return raw
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean)
		.map(hash => `${hash}^1`);
}

/** Read one page of commits for the graph view; ordering defaults to topological. */
export async function log(cwd: string, options: GitLogOptions): Promise<GitLogCommit[]> {
	const args = [
		"log",
		LOG_ORDER_FLAG[options.order ?? "topo"],
		"--no-color",
		"-z",
		"--format=%H%x1f%P%x1f%an%x1f%ae%x1f%ct%x1f%s",
		`--max-count=${options.maxCount}`,
	];
	if (options.firstParent) args.push("--first-parent");
	if (options.reflog) args.push("--reflog");
	if (options.skip) args.push(`--skip=${options.skip}`);
	for (const author of options.authors ?? []) args.push(`--author=${escapeGitRegexLiteral(author)}`);
	if (options.simplifyByDecoration) args.push("--simplify-by-decoration");
	// stash^1 for each stash entry; adding these as tips surfaces bases that no
	// branch reaches anymore (index/untracked parents are skipped by design).
	const stashBases = options.includeStashes ? await stashBaseRevs(cwd) : [];
	if (options.refs !== undefined) {
		args.push(...options.refs);
	} else {
		// "Show All": traverse every local branch and tag, not just HEAD, so
		// branches unreachable from HEAD still appear. HEAD is named explicitly
		// because it may be detached (no branch tip covers it).
		args.push("HEAD", "--branches", "--tags");
		if (options.includeRemotes) args.push("--remotes");
	}
	args.push(...stashBases);
	return parseLogRecords(await git(cwd, args));
}

/** One commit that touched a path, preserving that path's historical name. */
export interface GitFileLogEntry extends GitLogCommit {
	path: string;
}

export interface GitFileLogOptions {
	maxCount: number;
	skip?: number;
	follow?: boolean;
}

/** Parse `git log -z --name-only` output into per-path history entries. */
export function parseFileLog(raw: string, requestedPath: string): GitFileLogEntry[] {
	const commits: GitFileLogEntry[] = [];
	let current: GitFileLogEntry | null = null;
	let currentHasPath = false;

	for (const record of raw.split("\0")) {
		if (!record) continue;
		const fields = record.split("\x1f");
		if (fields.length === 6) {
			const [hash, parentList, author, email, epochSeconds, subject] = fields;
			const seconds = Number.parseInt(epochSeconds, 10);
			if (hash && Number.isFinite(seconds)) {
				if (current) commits.push(current);
				current = {
					hash,
					parents: parentList ? parentList.split(" ").filter(Boolean) : [],
					author,
					email,
					date: seconds * 1000,
					subject,
					path: requestedPath,
				};
				currentHasPath = false;
				continue;
			}
		}
		if (!current || currentHasPath) continue;
		const historicalPath = record.startsWith("\n") ? record.slice(1) : record;
		if (!historicalPath) continue;
		current.path = historicalPath;
		currentHasPath = true;
	}
	if (current) commits.push(current);
	return commits;
}

/** Read newest-first history for one path, optionally following renames. */
export async function fileLog(cwd: string, relPath: string, options: GitFileLogOptions): Promise<GitFileLogEntry[]> {
	const args = [
		"log",
		"--no-color",
		"-z",
		"--format=%H%x1f%P%x1f%an%x1f%ae%x1f%ct%x1f%s",
		"--name-only",
		`--max-count=${options.maxCount}`,
	];
	if (options.skip !== undefined) args.push(`--skip=${options.skip}`);
	if (options.follow) args.push("--follow");
	args.push("--", relPath);
	return parseFileLog(await git(cwd, args), relPath);
}

/** One run of consecutive lines attributed to the same commit. */
export interface GitBlameHunk {
	sha: string;
	author: string;
	email: string;
	date: number;
	summary: string;
	startLine: number;
	lineCount: number;
}

interface GitBlameMetadata {
	author: string;
	email: string;
	date: number;
	summary: string;
}

const BLAME_HEADER = /^([0-9a-f]+) \d+ (\d+)(?: \d+)?$/;

/** Parse `git blame --porcelain` into consecutive per-commit runs. */
export function parseBlamePorcelain(raw: string): GitBlameHunk[] {
	const hunks: GitBlameHunk[] = [];
	const metadataBySha = new Map<string, GitBlameMetadata>();
	const lines = raw.split("\n");
	let index = 0;

	while (index < lines.length) {
		const header = BLAME_HEADER.exec(lines[index]);
		if (!header) {
			index++;
			continue;
		}
		const sha = header[1];
		const startLine = Number.parseInt(header[2], 10);
		const cached = metadataBySha.get(sha);
		let author = cached?.author;
		let email = cached?.email;
		let date = cached?.date;
		let summary = cached?.summary;
		index++;

		while (index < lines.length && !lines[index].startsWith("\t") && !BLAME_HEADER.test(lines[index])) {
			const line = lines[index];
			if (line.startsWith("author ")) {
				author = line.slice("author ".length);
			} else if (line.startsWith("author-mail ")) {
				const mail = line.slice("author-mail ".length);
				email = mail.startsWith("<") && mail.endsWith(">") ? mail.slice(1, -1) : mail;
			} else if (line.startsWith("author-time ")) {
				const seconds = Number.parseInt(line.slice("author-time ".length), 10);
				if (Number.isFinite(seconds)) date = seconds * 1000;
			} else if (line.startsWith("summary ")) {
				summary = line.slice("summary ".length);
			}
			index++;
		}
		if (index < lines.length && lines[index].startsWith("\t")) index++;
		if (author === undefined || email === undefined || date === undefined || summary === undefined) continue;

		metadataBySha.set(sha, { author, email, date, summary });
		const previous = hunks[hunks.length - 1];
		if (previous && previous.sha === sha && previous.startLine + previous.lineCount === startLine) {
			previous.lineCount++;
		} else {
			hunks.push({ sha, author, email, date, summary, startLine, lineCount: 1 });
		}
	}
	return hunks;
}

/** Attribute each line of a path at a revision or in the current worktree. */
export async function blame(cwd: string, relPath: string, sha?: string): Promise<GitBlameHunk[]> {
	const args = ["blame", "--porcelain"];
	if (sha) args.push(sha);
	args.push("--", relPath);
	return parseBlamePorcelain(await git(cwd, args));
}

/** The repo's configured commit identity; null when git has neither name nor email. */
export async function identity(cwd: string): Promise<{ name: string; email: string } | null> {
	const [name, email] = await Promise.all([
		tryGit(cwd, ["config", "--get", "user.name"]),
		tryGit(cwd, ["config", "--get", "user.email"]),
	]);
	const trimmedName = name.trim();
	const trimmedEmail = email.trim();
	if (!trimmedName && !trimmedEmail) return null;
	return { name: trimmedName, email: trimmedEmail };
}

/** Read graph decorations and the checked-out HEAD in three parallel git calls. */
export async function refs(cwd: string): Promise<{ refs: GitRef[]; head: string | null; headBranch: string | null }> {
	// `for-each-ref` uses `%xx` (not pretty-format's `%xXX`) for control-byte
	// escapes. Ref names cannot contain newlines, so one formatted line is one
	// unambiguous record.
	const [rawRefs, rawHead, rawHeadBranch] = await Promise.all([
		git(cwd, ["for-each-ref", "--format=%(objectname)%1f%(refname)%1f%(objecttype)"]),
		tryGit(cwd, ["rev-parse", "--verify", "HEAD"]),
		tryGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]),
	]);
	const parsed: GitRef[] = [];
	for (const record of rawRefs.split("\n")) {
		if (!record) continue;
		const [hash, fullName, objectType] = record.split("\x1f");
		if (!hash || !fullName || !objectType) continue;
		if (fullName.startsWith("refs/heads/")) {
			parsed.push({ hash, kind: "branch", name: fullName.slice("refs/heads/".length) });
		} else if (fullName.startsWith("refs/remotes/")) {
			if (fullName.endsWith("/HEAD")) continue;
			parsed.push({ hash, kind: "remote", name: fullName.slice("refs/remotes/".length) });
		} else if (fullName.startsWith("refs/tags/")) {
			parsed.push({ hash, kind: "tag", name: fullName.slice("refs/tags/".length) });
		}
	}
	return {
		refs: parsed,
		head: rawHead.trim() || null,
		headBranch: rawHeadBranch.trim() || null,
	};
}

/** Per-file statistics for the change introduced by one commit. */
export async function commitFiles(cwd: string, sha: string): Promise<DiffFile[]> {
	const raw = await git(cwd, [
		"diff-tree",
		"--root",
		"--no-commit-id",
		"--no-ext-diff",
		"--no-renames",
		"--numstat",
		"-z",
		"-r",
		sha,
	]);
	return parseNumStat(raw);
}

/** Commit message body (everything after the subject line); empty when none. */
export async function commitBody(cwd: string, sha: string): Promise<string> {
	return (await git(cwd, ["log", "-1", "--no-color", "--format=%b", sha])).trimEnd();
}

/** Both repository versions of a path at a commit and its first parent. */
export async function commitFileVersions(cwd: string, sha: string, relPath: string): Promise<FileVersions> {
	const mime = imageMimeForPath(relPath);
	if (mime) {
		const [originalBytes, modifiedBytes] = await Promise.all([
			gitBuffer(cwd, ["show", `${sha}^:${relPath}`]),
			gitBuffer(cwd, ["show", `${sha}:${relPath}`]),
		]);
		const toUrl = (bytes: Buffer | null): string | null =>
			bytes && bytes.length > 0 ? `data:${mime};base64,${bytes.toString("base64")}` : null;
		return {
			original: "",
			modified: "",
			image: { original: toUrl(originalBytes), modified: toUrl(modifiedBytes), mime },
		};
	}
	const [original, modified] = await Promise.all([
		tryGit(cwd, ["show", `${sha}^:${relPath}`]),
		tryGit(cwd, ["show", `${sha}:${relPath}`]),
	]);
	return { original, modified };
}

/** Check out one commit directly, leaving HEAD detached. */
export async function checkoutCommit(cwd: string, sha: string): Promise<void> {
	await git(cwd, ["checkout", sha]);
}

/** Check out an existing local branch. */
export async function checkoutBranch(cwd: string, name: string): Promise<void> {
	await git(cwd, ["checkout", name]);
}

/** Create a local branch that tracks its remote-tracking counterpart. */
export async function checkoutRemoteBranch(cwd: string, remoteName: string, branchName: string): Promise<void> {
	await git(cwd, ["checkout", "-b", branchName, "--track", `${remoteName}/${branchName}`]);
}

/** Create a branch at a revision and optionally check it out. */
export async function createBranch(cwd: string, name: string, at: string, checkout: boolean): Promise<void> {
	await git(cwd, checkout ? ["checkout", "-b", name, at] : ["branch", name, at]);
}

/** Create a lightweight tag, or an annotated tag when a message is supplied. */
export async function createTag(cwd: string, name: string, at: string, message?: string): Promise<void> {
	await git(cwd, message === undefined ? ["tag", name, at] : ["tag", "-a", name, "-m", message, at]);
}

/** Delete a local branch, requiring it to be merged unless forced. */
export async function deleteBranch(cwd: string, name: string, force: boolean): Promise<void> {
	await git(cwd, ["branch", force ? "-D" : "-d", name]);
}

/** Delete one branch from a remote. */
export async function deleteRemoteBranch(cwd: string, remoteName: string, branchName: string): Promise<void> {
	await git(cwd, ["push", remoteName, "--delete", branchName], NETWORK_TIMEOUT_MS);
}

/** Delete a local tag. */
export async function deleteTag(cwd: string, name: string): Promise<void> {
	await git(cwd, ["tag", "-d", name]);
}

/** Rename a local branch. */
export async function renameBranch(cwd: string, oldName: string, newName: string): Promise<void> {
	await git(cwd, ["branch", "-m", oldName, newName]);
}

/** Merge a ref into the current branch. */
export async function merge(cwd: string, ref: string, noFf: boolean): Promise<void> {
	await git(cwd, noFf ? ["merge", "--no-ff", ref] : ["merge", ref]);
}

/** Apply one commit, selecting a parent when the source is a merge commit. */
export async function cherryPick(cwd: string, sha: string, mainline?: number): Promise<void> {
	await git(cwd, mainline === undefined ? ["cherry-pick", sha] : ["cherry-pick", "-m", String(mainline), sha]);
}

/** Revert one commit without opening an editor. */
export async function revertCommit(cwd: string, sha: string, mainline?: number): Promise<void> {
	const args = ["revert", "--no-edit"];
	if (mainline !== undefined) args.push("-m", String(mainline));
	args.push(sha);
	await git(cwd, args);
}

/** Rewrite HEAD's message while reusing its tree rather than the staged index. */
export async function amendCommitMessage(cwd: string, message: string): Promise<void> {
	await git(cwd, ["commit", "--amend", "--only", "-m", message]);
}

async function rebaseWithAbort(cwd: string, args: string[]): Promise<void> {
	try {
		await git(cwd, args);
	} catch (error) {
		// Rebase failures leave sequencer state behind. The graph treats rebase
		// actions as atomic, so clean it up while preserving the original error.
		await tryGit(cwd, ["rebase", "--abort"]);
		throw error;
	}
}

/** Remove one commit from the current branch's history. */
export async function dropCommit(cwd: string, sha: string): Promise<void> {
	await rebaseWithAbort(cwd, ["rebase", "--onto", `${sha}^`, sha]);
}

/** Replay the current branch on top of one revision. */
export async function rebaseOnto(cwd: string, sha: string): Promise<void> {
	await rebaseWithAbort(cwd, ["rebase", sha]);
}

/** Pull one remote branch with merge semantics, leaving conflicts for the user. */
export async function pull(cwd: string, remoteName: string, branchName: string): Promise<void> {
	await git(cwd, ["pull", "--no-rebase", remoteName, branchName], NETWORK_TIMEOUT_MS);
}

/** Stash tracked changes and optionally untracked paths. */
export async function stashPush(cwd: string, message?: string, includeUntracked?: boolean): Promise<void> {
	const args = ["stash", "push"];
	if (includeUntracked) args.push("-u");
	if (message !== undefined) args.push("-m", message);
	await git(cwd, args);
}

/** Reset uncommitted tracked state while keeping or discarding worktree edits. */
export async function resetUncommitted(cwd: string, mode: "mixed" | "hard"): Promise<void> {
	await git(cwd, ["reset", `--${mode}`, "HEAD"]);
}

/** Permanently remove untracked files and, when requested, directories. */
export async function cleanUntracked(cwd: string, directories: boolean): Promise<void> {
	await git(cwd, ["clean", directories ? "-fd" : "-f"]);
}

/** Reset HEAD and the requested repository state to a commit. */
export async function resetTo(cwd: string, sha: string, mode: "soft" | "mixed" | "hard"): Promise<void> {
	await git(cwd, ["reset", `--${mode}`, sha]);
}

/** Per-file statistics between two arbitrary commits. */
export async function compareCommits(cwd: string, from: string, to: string): Promise<DiffFile[]> {
	const raw = await git(cwd, ["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", from, to]);
	return parseNumStat(raw);
}

/** Both repository versions of a path at two arbitrary commits. */
export async function compareFileVersions(
	cwd: string,
	from: string,
	to: string,
	relPath: string,
): Promise<FileVersions> {
	const mime = imageMimeForPath(relPath);
	if (mime) {
		const [originalBytes, modifiedBytes] = await Promise.all([
			gitBuffer(cwd, ["show", `${from}:${relPath}`]),
			gitBuffer(cwd, ["show", `${to}:${relPath}`]),
		]);
		const toUrl = (bytes: Buffer | null): string | null =>
			bytes && bytes.length > 0 ? `data:${mime};base64,${bytes.toString("base64")}` : null;
		return {
			original: "",
			modified: "",
			image: { original: toUrl(originalBytes), modified: toUrl(modifiedBytes), mime },
		};
	}
	const [original, modified] = await Promise.all([
		tryGit(cwd, ["show", `${from}:${relPath}`]),
		tryGit(cwd, ["show", `${to}:${relPath}`]),
	]);
	return { original, modified };
}

/** Fetch and prune the default remote; network operations get a generous timeout. */
export async function fetch(cwd: string): Promise<void> {
	await git(cwd, ["fetch", "--prune"], NETWORK_TIMEOUT_MS);
}

/** Compare HEAD with its configured upstream, or return null when none exists. */
export async function aheadBehind(cwd: string): Promise<{ ahead: number; behind: number } | null> {
	const raw = (await tryGit(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])).trim();
	if (!raw) return null;
	const [aheadRaw, behindRaw] = raw.split(/\s+/);
	const ahead = Number.parseInt(aheadRaw, 10);
	const behind = Number.parseInt(behindRaw, 10);
	return Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead, behind } : null;
}

/**
 * Fetch both sides of a file's diff: HEAD versus the index for `staged`, the
 * index versus the working tree for `unstaged`; otherwise the base revision
 * (HEAD for `worktree`, the merge-base for `branch`) versus the working tree.
 * Missing sides come back empty (new file → no original; deleted file → no
 * modified).
 */
export async function fileVersions(cwd: string, mode: GitDiffMode, relPath: string): Promise<FileVersions> {
	if (mode === "staged") {
		const mime = imageMimeForPath(relPath);
		if (mime) {
			const [originalBytes, modifiedBytes] = await Promise.all([
				gitBuffer(cwd, ["show", `HEAD:${relPath}`]),
				gitBuffer(cwd, ["show", `:${relPath}`]),
			]);
			const toUrl = (bytes: Buffer | null): string | null =>
				bytes && bytes.length > 0 ? `data:${mime};base64,${bytes.toString("base64")}` : null;
			return {
				original: "",
				modified: "",
				image: { original: toUrl(originalBytes), modified: toUrl(modifiedBytes), mime },
			};
		}
		const [original, modified] = await Promise.all([
			tryGit(cwd, ["show", `HEAD:${relPath}`]),
			tryGit(cwd, ["show", `:${relPath}`]),
		]);
		return { original, modified };
	}
	// The original side: the index for `unstaged`, a revision otherwise.
	const originalSpec =
		mode === "unstaged" ? `:${relPath}` : `${mode === "branch" ? await mergeBase(cwd) : "HEAD"}:${relPath}`;
	const mime = imageMimeForPath(relPath);
	if (mime) {
		const originalBytes = await gitBuffer(cwd, ["show", originalSpec]);
		let modifiedBytes: Buffer | null = null;
		try {
			modifiedBytes = await fs.readFile(path.join(cwd, relPath));
		} catch {
			// Deleted or unreadable in the working tree.
		}
		const toUrl = (bytes: Buffer | null): string | null =>
			bytes && bytes.length > 0 ? `data:${mime};base64,${bytes.toString("base64")}` : null;
		return {
			original: "",
			modified: "",
			image: { original: toUrl(originalBytes), modified: toUrl(modifiedBytes), mime },
		};
	}
	const original = await tryGit(cwd, ["show", originalSpec]);
	let modified = "";
	try {
		modified = await fs.readFile(path.join(cwd, relPath), "utf8");
	} catch {
		// Deleted or unreadable in the working tree.
	}
	return { original, modified };
}

/** One entry from `git stash list`. */
export interface GitStashEntry {
	index: number;
	hash: string;
	/** Full parent hashes: [base commit, index tree, (untracked tree)]. */
	parents: string[];
	message: string;
	branch: string | null;
	date: number;
}

/** A discovered git repository: absolute path plus its directory name. */
export interface GitRepo {
	path: string;
	name: string;
}

const REPO_SCAN_MAX_DEPTH = 4;
const REPO_SCAN_SKIP = new Set([
	"node_modules",
	".git",
	"dist",
	"out",
	"build",
	"target",
	".cache",
	"vendor",
	".next",
	"coverage",
	"tmp",
	".turbo",
	".venv",
]);

/** Discover git repositories at and beneath a root (bounded, ignore-aware scan). */
export async function listRepos(root: string): Promise<GitRepo[]> {
	const found = new Map<string, string>();
	const isRepo = async (dir: string): Promise<boolean> => {
		try {
			await fs.access(path.join(dir, ".git"));
			return true;
		} catch {
			return false;
		}
	};
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (await isRepo(dir)) found.set(dir, path.basename(dir));
		if (depth >= REPO_SCAN_MAX_DEPTH) return;
		const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries
				.filter(entry => entry.isDirectory() && !entry.name.startsWith(".") && !REPO_SCAN_SKIP.has(entry.name))
				.map(entry => walk(path.join(dir, entry.name), depth + 1)),
		);
	};
	await walk(root, 0);
	return [...found]
		.map(([repoPath, name]) => ({ path: repoPath, name }))
		.sort((left, right) => {
			if (left.path === root) return -1;
			if (right.path === root) return 1;
			return left.name.localeCompare(right.name);
		});
}

const STASH_FIELD = "\x1f";

/** Parse `git stash list` into structured entries (empty when none / not a repo). */
export async function stashList(cwd: string): Promise<GitStashEntry[]> {
	const raw = await tryGit(cwd, [
		"stash",
		"list",
		"-z",
		`--format=%gd${STASH_FIELD}%H${STASH_FIELD}%ct${STASH_FIELD}%P${STASH_FIELD}%gs`,
	]);
	const entries: GitStashEntry[] = [];
	for (const record of raw.split("\0")) {
		if (!record) continue;
		const [selector = "", hash = "", epoch = "", parentList = "", subject = ""] = record.split(STASH_FIELD);
		const indexMatch = /stash@\{(\d+)\}/.exec(selector);
		const branchMatch = /^(?:WIP on|On) ([^:]+):/.exec(subject);
		entries.push({
			index: indexMatch ? Number(indexMatch[1]) : entries.length,
			hash,
			parents: parentList ? parentList.split(" ").filter(Boolean) : [],
			message: subject,
			branch: branchMatch ? branchMatch[1] : null,
			date: Number(epoch) * 1000,
		});
	}
	return entries;
}

/** Restore a stash entry, keeping it in the stash list. */
export async function stashApply(cwd: string, index: number): Promise<void> {
	await git(cwd, ["stash", "apply", `stash@{${index}}`]);
}

/** Restore a stash entry and remove it from the stash list. */
export async function stashPop(cwd: string, index: number): Promise<void> {
	await git(cwd, ["stash", "pop", `stash@{${index}}`]);
}

/** Discard a stash entry without restoring it. */
export async function stashDrop(cwd: string, index: number): Promise<void> {
	await git(cwd, ["stash", "drop", `stash@{${index}}`]);
}

/** Push one branch to a remote; force uses --force-with-lease for safety. */
export async function push(
	cwd: string,
	remote: string,
	branch: string,
	setUpstream: boolean,
	force: boolean,
): Promise<void> {
	const args = ["push"];
	if (force) args.push("--force-with-lease");
	if (setUpstream) args.push("--set-upstream");
	args.push(remote, branch);
	await git(cwd, args, NETWORK_TIMEOUT_MS);
}

/** Write a git archive of a tree-ish to a file in zip or gzipped-tar format. */
export async function archiveCommit(
	cwd: string,
	treeish: string,
	output: string,
	format: "zip" | "tar.gz",
): Promise<void> {
	await git(cwd, ["archive", `--format=${format}`, "--output", output, treeish]);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Squash a contiguous run of commits into their oldest via a scripted
 * interactive rebase: selected commits above the oldest become `fixup`, folding
 * their changes in while keeping the oldest's message. A supplied `message`
 * rewords the resulting commit. Commits may arrive in any order but must form an
 * unbroken chain on the current branch; a failed rebase is aborted so the work
 * tree is never left mid-rebase.
 */
export async function squashCommits(cwd: string, commits: string[], message?: string): Promise<void> {
	if (commits.length < 2) throw new Error("Select at least two commits to squash");
	const resolved = await Promise.all(commits.map(commit => git(cwd, ["rev-parse", commit]).then(out => out.trim())));
	const selected = new Set(resolved);
	const history = (await git(cwd, ["rev-list", "--topo-order", "HEAD"]))
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
	const positions = resolved.map(hash => history.indexOf(hash));
	if (positions.some(pos => pos < 0)) throw new Error("All selected commits must be on the current branch");
	const newestPos = Math.min(...positions);
	const oldestPos = Math.max(...positions);
	if (oldestPos - newestPos + 1 !== selected.size) throw new Error("Selected commits must be contiguous");
	const oldest = history[oldestPos];
	const hasParent = oldestPos + 1 < history.length;
	const fixups = history.slice(newestPos, oldestPos);
	const wantsReword = message !== undefined && message.trim().length > 0;
	const scriptDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-squash-"));
	const sequencePath = path.join(scriptDir, "sequence.cjs");
	const editorPath = path.join(scriptDir, "editor.cjs");
	await fs.writeFile(
		sequencePath,
		[
			'const fs = require("node:fs");',
			"const file = process.argv[2];",
			'const fixups = (process.env.OMP_SQUASH_FIXUPS || "").split(",").filter(Boolean);',
			'const reword = (process.env.OMP_SQUASH_REWORD || "").split(",").filter(Boolean);',
			'const lines = fs.readFileSync(file, "utf8").split("\\n").map(line => {',
			"\tconst match = /^pick (\\S+)/.exec(line);",
			"\tif (!match) return line;",
			'\tif (fixups.some(hash => hash.startsWith(match[1]))) return line.replace(/^pick /, "fixup ");',
			'\tif (reword.some(hash => hash.startsWith(match[1]))) return line.replace(/^pick /, "reword ");',
			"\treturn line;",
			"});",
			'fs.writeFileSync(file, lines.join("\\n"));',
		].join("\n"),
	);
	await fs.writeFile(
		editorPath,
		'require("node:fs").writeFileSync(process.argv[2], process.env.OMP_SQUASH_MESSAGE || "");\n',
	);
	const runtime = shellQuote(process.execPath);
	await runRebaseWithScript(
		cwd,
		hasParent ? ["rebase", "-i", `${oldest}^`] : ["rebase", "-i", "--root"],
		{
			...process.env,
			GIT_SEQUENCE_EDITOR: `${runtime} ${shellQuote(sequencePath)}`,
			GIT_EDITOR: wantsReword ? `${runtime} ${shellQuote(editorPath)}` : "true",
			OMP_SQUASH_FIXUPS: fixups.join(","),
			OMP_SQUASH_REWORD: wantsReword ? oldest : "",
			OMP_SQUASH_MESSAGE: wantsReword ? (message ?? "") : "",
		},
		scriptDir,
	);
}

/** Run a scripted interactive rebase, aborting the rebase and cleaning up on failure. */
async function runRebaseWithScript(
	cwd: string,
	rebaseArgs: string[],
	env: NodeJS.ProcessEnv,
	scriptDir: string,
): Promise<void> {
	try {
		await execFileAsync("git", rebaseArgs, { cwd, maxBuffer: MAX_GIT_BUFFER, env });
	} catch (error) {
		await git(cwd, ["rebase", "--abort"]).catch(() => {});
		if (error && typeof error === "object" && "stderr" in error) {
			const stderr = error.stderr;
			const detail = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString() : null;
			if (detail) throw new Error(detail);
		}
		throw error instanceof Error ? error : new Error(String(error));
	} finally {
		await fs.rm(scriptDir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Drop selected commits from the current branch via a scripted interactive
 * rebase (each line becomes `drop`). Commits need not be contiguous; a rebase
 * that conflicts is aborted, leaving the branch untouched.
 */
export async function dropCommits(cwd: string, commits: string[]): Promise<void> {
	if (commits.length === 0) throw new Error("Select at least one commit to drop");
	const resolved = await Promise.all(commits.map(commit => git(cwd, ["rev-parse", commit]).then(out => out.trim())));
	const history = (await git(cwd, ["rev-list", "--topo-order", "HEAD"]))
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
	const positions = resolved.map(hash => history.indexOf(hash));
	if (positions.some(pos => pos < 0)) throw new Error("All selected commits must be on the current branch");
	const oldestPos = Math.max(...positions);
	const oldest = history[oldestPos];
	const hasParent = oldestPos + 1 < history.length;
	const scriptDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-drop-"));
	const sequencePath = path.join(scriptDir, "sequence.cjs");
	await fs.writeFile(
		sequencePath,
		[
			'const fs = require("node:fs");',
			"const file = process.argv[2];",
			'const drops = (process.env.OMP_DROP_COMMITS || "").split(",").filter(Boolean);',
			'const lines = fs.readFileSync(file, "utf8").split("\\n").map(line => {',
			"\tconst match = /^pick (\\S+)/.exec(line);",
			'\tif (match && drops.some(hash => hash.startsWith(match[1]))) return line.replace(/^pick /, "drop ");',
			"\treturn line;",
			"});",
			'fs.writeFileSync(file, lines.join("\\n"));',
		].join("\n"),
	);
	const runtime = shellQuote(process.execPath);
	await runRebaseWithScript(
		cwd,
		hasParent ? ["rebase", "-i", `${oldest}^`] : ["rebase", "-i", "--root"],
		{
			...process.env,
			GIT_SEQUENCE_EDITOR: `${runtime} ${shellQuote(sequencePath)}`,
			GIT_EDITOR: "true",
			OMP_DROP_COMMITS: resolved.join(","),
		},
		scriptDir,
	);
}

/** Which config file a value was read from; `null` when unset in both scopes. */
export type GitConfigScope = "local" | "global";

/** The effective commit identity: local config falling back to global, per key. */
export interface GitConfigUser {
	userName: string | null;
	userEmail: string | null;
	nameScope: GitConfigScope | null;
	emailScope: GitConfigScope | null;
}

/** Read one config key, preferring the repository-local scope over the global one. */
async function configEntry(cwd: string, key: string): Promise<{ value: string | null; scope: GitConfigScope | null }> {
	const local = (await tryGit(cwd, ["config", "--local", "--get", key])).trim();
	if (local) return { value: local, scope: "local" };
	const global = (await tryGit(cwd, ["config", "--global", "--get", key])).trim();
	if (global) return { value: global, scope: "global" };
	return { value: null, scope: null };
}

/** `user.name`/`user.email` as commits would record them, with the scope each came from. */
export async function configUser(cwd: string): Promise<GitConfigUser> {
	const [name, email] = await Promise.all([configEntry(cwd, "user.name"), configEntry(cwd, "user.email")]);
	return { userName: name.value, userEmail: email.value, nameScope: name.scope, emailScope: email.scope };
}

/** Write `user.name`/`user.email` into the repository-local config. */
export async function configSetUser(cwd: string, options: { name?: string; email?: string }): Promise<void> {
	if (options.name === undefined && options.email === undefined)
		throw new InvalidGitRequestError("nothing to set: provide name and/or email");
	if (options.name !== undefined) {
		if (options.name.trim().length === 0) throw new InvalidGitRequestError("user.name must not be empty");
		await git(cwd, ["config", "--local", "user.name", options.name]);
	}
	if (options.email !== undefined) {
		if (options.email.trim().length === 0) throw new InvalidGitRequestError("user.email must not be empty");
		await git(cwd, ["config", "--local", "user.email", options.email]);
	}
}

/** One configured remote and its fetch/push URLs (null when a side is unset). */
export interface GitRemote {
	name: string;
	fetchUrl: string | null;
	pushUrl: string | null;
}

/** Git's own constraint is looser, but every sane remote name fits this shape. */
const REMOTE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

function assertRemoteName(name: string): void {
	if (!REMOTE_NAME_PATTERN.test(name))
		throw new InvalidGitRequestError(`invalid remote name: ${JSON.stringify(name)}`);
}

function assertRemoteUrl(url: string): void {
	if (url.trim().length === 0) throw new InvalidGitRequestError("remote url must not be empty");
}

/** Parse `git remote -v` into one entry per remote (empty when none / not a repo). */
export async function remoteList(cwd: string): Promise<GitRemote[]> {
	const raw = await tryGit(cwd, ["remote", "-v"]);
	const remotes = new Map<string, GitRemote>();
	for (const line of raw.split("\n")) {
		// `name<TAB>url (fetch|push)`; the greedy URL group tolerates spaces in URLs.
		const match = /^(\S+)\t(.*) \((fetch|push)\)$/.exec(line);
		if (!match) continue;
		const [, name, url, kind] = match;
		let remote = remotes.get(name);
		if (!remote) {
			remote = { name, fetchUrl: null, pushUrl: null };
			remotes.set(name, remote);
		}
		if (kind === "fetch") remote.fetchUrl = url;
		else remote.pushUrl = url;
	}
	return [...remotes.values()];
}

/** Register a new remote; git itself rejects duplicates. */
export async function remoteAdd(cwd: string, name: string, url: string): Promise<void> {
	assertRemoteName(name);
	assertRemoteUrl(url);
	await git(cwd, ["remote", "add", name, url]);
}

/** Remove a remote and its remote-tracking refs. */
export async function remoteRemove(cwd: string, name: string): Promise<void> {
	assertRemoteName(name);
	await git(cwd, ["remote", "remove", name]);
}

/** Rewrite a remote's fetch URL, or its push URL when `push` is set. */
export async function remoteSetUrl(cwd: string, name: string, url: string, push?: boolean): Promise<void> {
	assertRemoteName(name);
	assertRemoteUrl(url);
	await git(cwd, push ? ["remote", "set-url", "--push", name, url] : ["remote", "set-url", name, url]);
}

/** Drop remote-tracking refs deleted on the remote; contacts the network. */
export async function remotePrune(cwd: string, name: string): Promise<void> {
	assertRemoteName(name);
	await git(cwd, ["remote", "prune", name], NETWORK_TIMEOUT_MS);
}
