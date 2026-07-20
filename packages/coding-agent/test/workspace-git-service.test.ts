/**
 * Contract tests for the native `git` host capability, exercised against a real
 * temporary git repository.
 *
 * Defends: porcelain status parsing (branch + changed entries), worktree diff
 * content, numstat add/delete counts, and the default-branch fallback.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	amendCommitMessage,
	checkoutRemoteBranch,
	cherryPick,
	cleanUntracked,
	compareCommits,
	compareFileVersions,
	createBranch,
	createTag,
	defaultBranch,
	deleteBranch,
	deleteRemoteBranch,
	diff,
	diffStat,
	dropCommit,
	fileVersions,
	log,
	merge,
	pull,
	rebaseOnto,
	renameBranch,
	resetTo,
	resetUncommitted,
	revertCommit,
	stashPush,
	status,
} from "@oh-my-pi/pi-coding-agent/modes/serve/workspace/git-service";

let repo: string;

function run(args: string[]): void {
	execFileSync("git", args, {
		cwd: repo,
		stdio: "ignore",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		},
	});
}

function readGit(args: string[], cwd = repo): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		},
	}).trim();
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

beforeEach(async () => {
	repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-git-"));
	run(["init", "-q", "-b", "main"]);
	run(["config", "user.name", "t"]);
	run(["config", "user.email", "t@t"]);
	await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nline2\n");
	run(["add", "-A"]);
	run(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
});

afterEach(async () => {
	await fs.rm(repo, { recursive: true, force: true });
});

describe("git status", () => {
	it("reports the current branch and modified/untracked entries", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nchanged\n");
		await fs.writeFile(path.join(repo, "untracked.txt"), "new\n");

		const result = await status(repo);
		expect(result.branch).toBe("main");
		const tracked = result.entries.find(e => e.path === "tracked.txt");
		expect(tracked?.worktree).toBe("M");
		const untracked = result.entries.find(e => e.path === "untracked.txt");
		expect(untracked?.index).toBe("?");
	});

	it("parses special-character filenames raw (-z disables path quoting)", async () => {
		// Space + non-ASCII: git quotes this in porcelain output unless `-z` is
		// used, so a correct parse proves the NUL-separated path handling.
		const name = "spécial file.txt";
		await fs.writeFile(path.join(repo, name), "hi\n");
		const result = await status(repo);
		const entry = result.entries.find(e => e.path === name);
		expect(entry).toBeDefined();
		expect(entry?.index).toBe("?");
	});

	it("returns no entries for a clean tree", async () => {
		const result = await status(repo);
		expect(result.isRepo).toBe(true);
		expect(result.entries).toEqual([]);
	});

	it("reports isRepo:false for a directory outside any git work tree", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-nogit-"));
		try {
			const result = await status(outside);
			expect(result).toEqual({ isRepo: false, branch: null, entries: [] });
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});

describe("git diff", () => {
	it("worktree diff includes the uncommitted change", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nchanged\n");
		const out = await diff(repo, "worktree");
		expect(out).toContain("-line2");
		expect(out).toContain("+changed");
	});

	it("scopes a worktree diff to a single path", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nchanged\n");
		await fs.writeFile(path.join(repo, "other.txt"), "x\n");
		run(["add", "other.txt"]);
		const out = await diff(repo, "worktree", "tracked.txt");
		expect(out).toContain("tracked.txt");
		expect(out).not.toContain("other.txt");
	});
});

describe("git diffStat", () => {
	it("reports per-file add/delete counts", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nline2\nline3\nline4\n");
		const files = await diffStat(repo, "worktree");
		const entry = files.find(f => f.path === "tracked.txt");
		expect(entry?.additions).toBe(2);
		expect(entry?.deletions).toBe(0);
	});

	it("reports counts for a special-character filename", async () => {
		const name = "spécial file.txt";
		await fs.writeFile(path.join(repo, name), "a\nb\n");
		run(["add", "--", name]);
		run(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "add special"]);
		await fs.writeFile(path.join(repo, name), "a\nb\nc\n");
		const files = await diffStat(repo, "worktree");
		const entry = files.find(f => f.path === name);
		expect(entry?.additions).toBe(1);
		expect(entry?.deletions).toBe(0);
	});
});

describe("default branch", () => {
	it("falls back to main when there is no remote HEAD", async () => {
		expect(await defaultBranch(repo)).toBe("main");
	});
});

describe("git fileVersions", () => {
	it("returns HEAD content as original and the working tree as modified", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nedited\n");
		const versions = await fileVersions(repo, "worktree", "tracked.txt");
		expect(versions.original).toBe("line1\nline2\n");
		expect(versions.modified).toBe("line1\nedited\n");
	});

	it("returns an empty original for a new untracked file", async () => {
		await fs.writeFile(path.join(repo, "fresh.txt"), "brand new\n");
		const versions = await fileVersions(repo, "worktree", "fresh.txt");
		expect(versions.original).toBe("");
		expect(versions.modified).toBe("brand new\n");
	});
});

describe("git fileVersions images", () => {
	it("returns base64 data URLs for both sides of a modified image", async () => {
		const base = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
		await fs.writeFile(path.join(repo, "logo.png"), base);
		run(["add", "--", "logo.png"]);
		run(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "add png"]);
		const edited = Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6, 7]);
		await fs.writeFile(path.join(repo, "logo.png"), edited);

		const versions = await fileVersions(repo, "worktree", "logo.png");
		expect(versions.image?.mime).toBe("image/png");
		expect(versions.image?.original?.startsWith("data:image/png;base64,")).toBe(true);
		const modifiedB64 = versions.image?.modified?.split(",")[1] ?? "";
		expect(Buffer.from(modifiedB64, "base64").equals(edited)).toBe(true);
	});

	it("returns a null original for a new untracked image", async () => {
		await fs.writeFile(path.join(repo, "fresh.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]));
		const versions = await fileVersions(repo, "worktree", "fresh.png");
		expect(versions.image?.original).toBeNull();
		expect(versions.image?.modified?.startsWith("data:image/png;base64,")).toBe(true);
	});
});

describe("git graph mutations", () => {
	it("creates a branch with and without checking it out", async () => {
		const initial = readGit(["rev-parse", "HEAD"]);
		await createBranch(repo, "kept", initial, false);
		expect(readGit(["branch", "--show-current"])).toBe("main");
		expect(readGit(["rev-parse", "kept"])).toBe(initial);

		await createBranch(repo, "active", initial, true);
		expect(readGit(["branch", "--show-current"])).toBe("active");
	});

	it("creates lightweight and annotated tags", async () => {
		const initial = readGit(["rev-parse", "HEAD"]);
		await createTag(repo, "lightweight", initial);
		await createTag(repo, "annotated", initial, "release note");

		expect(readGit(["cat-file", "-t", "lightweight"])).toBe("commit");
		expect(readGit(["cat-file", "-t", "annotated"])).toBe("tag");
		expect(readGit(["for-each-ref", "--format=%(contents)", "refs/tags/annotated"])).toContain("release note");
	});

	it("requires force to delete an unmerged branch", async () => {
		run(["checkout", "-q", "-b", "unmerged"]);
		await fs.writeFile(path.join(repo, "feature.txt"), "feature\n");
		run(["add", "feature.txt"]);
		run(["commit", "-q", "-m", "feature"]);
		run(["checkout", "-q", "main"]);

		await expect(deleteBranch(repo, "unmerged", false)).rejects.toThrow("not fully merged");
		expect(readGit(["show-ref", "--verify", "refs/heads/unmerged"])).not.toBe("");
		await deleteBranch(repo, "unmerged", true);
		expect(readGit(["branch", "--list", "unmerged"])).toBe("");
	});

	it("renames a local branch", async () => {
		await createBranch(repo, "old-name", "HEAD", false);
		await renameBranch(repo, "old-name", "new-name");
		expect(readGit(["branch", "--list", "old-name"])).toBe("");
		expect(readGit(["branch", "--list", "new-name"])).toContain("new-name");
	});

	it("creates a merge commit with --no-ff", async () => {
		run(["checkout", "-q", "-b", "feature"]);
		await fs.writeFile(path.join(repo, "feature.txt"), "feature\n");
		run(["add", "feature.txt"]);
		run(["commit", "-q", "-m", "feature"]);
		run(["checkout", "-q", "main"]);

		await merge(repo, "feature", true);
		expect(readGit(["rev-list", "--parents", "-n", "1", "HEAD"]).split(/\s+/)).toHaveLength(3);
	});

	it("cherry-picks a change onto the current branch", async () => {
		run(["checkout", "-q", "-b", "feature"]);
		await fs.writeFile(path.join(repo, "picked.txt"), "picked\n");
		run(["add", "picked.txt"]);
		run(["commit", "-q", "-m", "pick me"]);
		const picked = readGit(["rev-parse", "HEAD"]);
		run(["checkout", "-q", "main"]);

		await cherryPick(repo, picked);
		expect(await fs.readFile(path.join(repo, "picked.txt"), "utf8")).toBe("picked\n");
	});

	it("reverts a commit without opening an editor", async () => {
		await fs.writeFile(path.join(repo, "reverted.txt"), "temporary\n");
		run(["add", "reverted.txt"]);
		run(["commit", "-q", "-m", "temporary"]);
		const reverted = readGit(["rev-parse", "HEAD"]);

		await revertCommit(repo, reverted);
		expect(await exists(path.join(repo, "reverted.txt"))).toBe(false);
		expect(readGit(["log", "-1", "--format=%s"])).toContain("Revert");
	});

	it("resets hard and mixed with their distinct worktree behavior", async () => {
		const initial = readGit(["rev-parse", "HEAD"]);
		await fs.writeFile(path.join(repo, "tracked.txt"), "second\n");
		run(["add", "tracked.txt"]);
		run(["commit", "-q", "-m", "second"]);
		const second = readGit(["rev-parse", "HEAD"]);

		await resetTo(repo, initial, "hard");
		expect(readGit(["rev-parse", "HEAD"])).toBe(initial);
		expect(await fs.readFile(path.join(repo, "tracked.txt"), "utf8")).toBe("line1\nline2\n");

		await resetTo(repo, second, "mixed");
		expect(readGit(["rev-parse", "HEAD"])).toBe(second);
		expect(await fs.readFile(path.join(repo, "tracked.txt"), "utf8")).toBe("line1\nline2\n");
		expect(readGit(["status", "--porcelain"])).toBe("M tracked.txt");
	});
});

describe("git graph comparison", () => {
	it("returns numstat entries and both file versions between commits", async () => {
		const initial = readGit(["rev-parse", "HEAD"]);
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nchanged\nadded\n");
		await fs.writeFile(path.join(repo, "new.txt"), "new\n");
		run(["add", "-A"]);
		run(["commit", "-q", "-m", "second"]);
		const second = readGit(["rev-parse", "HEAD"]);

		const files = await compareCommits(repo, initial, second);
		expect(files).toContainEqual({ path: "tracked.txt", additions: 2, deletions: 1 });
		expect(files).toContainEqual({ path: "new.txt", additions: 1, deletions: 0 });
		const versions = await compareFileVersions(repo, initial, second, "tracked.txt");
		expect(versions.original).toBe("line1\nline2\n");
		expect(versions.modified).toBe("line1\nchanged\nadded\n");
	});
});

describe("git remote branch mutations", () => {
	it("checks out a tracked local branch and deletes its remote counterpart", async () => {
		const bare = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-git-remote-"));
		try {
			readGit(["init", "--bare", "-q", bare]);
			run(["remote", "add", "origin", `file://${bare}`]);
			run(["push", "-q", "-u", "origin", "main"]);
			run(["checkout", "-q", "-b", "feature"]);
			await fs.writeFile(path.join(repo, "remote.txt"), "remote\n");
			run(["add", "remote.txt"]);
			run(["commit", "-q", "-m", "remote feature"]);
			run(["push", "-q", "-u", "origin", "feature"]);
			run(["checkout", "-q", "main"]);
			run(["branch", "-D", "feature"]);

			await checkoutRemoteBranch(repo, "origin", "feature");
			expect(readGit(["branch", "--show-current"])).toBe("feature");
			expect(readGit(["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe("origin/feature");
			await deleteRemoteBranch(repo, "origin", "feature");
			expect(readGit(["ls-remote", "--heads", "origin", "feature"])).toBe("");
		} finally {
			await fs.rm(bare, { recursive: true, force: true });
		}
	});
});

describe("git graph filters", () => {
	it("filters authors as regex-escaped literals", async () => {
		await fs.writeFile(path.join(repo, "literal.txt"), "literal\n");
		run(["add", "literal.txt"]);
		run(["commit", "-q", "--author=A.* <literal@example.com>", "-m", "literal author"]);
		await fs.writeFile(path.join(repo, "wildcard.txt"), "wildcard\n");
		run(["add", "wildcard.txt"]);
		run(["commit", "-q", "--author=Anything <wildcard@example.com>", "-m", "wildcard author"]);

		const commits = await log(repo, { maxCount: 20, authors: ["A.*"] });
		expect(commits.map(commit => commit.subject)).toEqual(["literal author"]);
	});

	it("traverses only explicitly selected refs", async () => {
		const initial = readGit(["rev-parse", "HEAD"]);
		run(["checkout", "-q", "-b", "feature"]);
		await fs.writeFile(path.join(repo, "feature-only.txt"), "feature\n");
		run(["add", "feature-only.txt"]);
		run(["commit", "-q", "-m", "feature only"]);
		run(["checkout", "-q", "main"]);
		await fs.writeFile(path.join(repo, "main-only.txt"), "main\n");
		run(["add", "main-only.txt"]);
		run(["commit", "-q", "-m", "main only"]);

		const commits = await log(repo, { maxCount: 20, refs: ["feature"] });
		expect(commits.map(commit => commit.subject)).toEqual(["feature only", "init"]);
		expect(commits.at(-1)?.hash).toBe(initial);
	});

	it("simplifies an undecorated linear history", async () => {
		for (let index = 1; index <= 4; index++) {
			await fs.writeFile(path.join(repo, `linear-${index}.txt`), `${index}\n`);
			run(["add", `linear-${index}.txt`]);
			run(["commit", "-q", "-m", `linear ${index}`]);
		}

		const full = await log(repo, { maxCount: 20 });
		const simplified = await log(repo, { maxCount: 20, simplifyByDecoration: true });
		expect(simplified.length).toBeLessThan(full.length);
		expect(simplified[0]?.hash).toBe(full[0]?.hash);
	});
});

describe("git graph history rewriting", () => {
	it("amends only the HEAD message and leaves staged content out of the tree", async () => {
		await fs.writeFile(path.join(repo, "message.txt"), "committed\n");
		run(["add", "message.txt"]);
		run(["commit", "-q", "-m", "old subject"]);
		await fs.writeFile(path.join(repo, "message.txt"), "staged later\n");
		run(["add", "message.txt"]);

		await amendCommitMessage(repo, "new subject");

		expect(readGit(["log", "-1", "--format=%s"])).toBe("new subject");
		expect(readGit(["show", "HEAD:message.txt"])).toBe("committed");
		expect(readGit(["status", "--porcelain"])).toBe("M  message.txt");
	});

	it("drops a middle commit while replaying its descendants", async () => {
		await fs.writeFile(path.join(repo, "middle.txt"), "middle\n");
		run(["add", "middle.txt"]);
		run(["commit", "-q", "-m", "middle"]);
		const middle = readGit(["rev-parse", "HEAD"]);
		await fs.writeFile(path.join(repo, "top.txt"), "top\n");
		run(["add", "top.txt"]);
		run(["commit", "-q", "-m", "top"]);

		await dropCommit(repo, middle);

		expect(readGit(["log", "--format=%s"])).toBe("top\ninit");
		expect(await exists(path.join(repo, "middle.txt"))).toBe(false);
		expect(await fs.readFile(path.join(repo, "top.txt"), "utf8")).toBe("top\n");
	});

	it("surfaces a conflicting drop error and aborts the rebase", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nmiddle\n");
		run(["add", "tracked.txt"]);
		run(["commit", "-q", "-m", "middle edit"]);
		const middle = readGit(["rev-parse", "HEAD"]);
		await fs.writeFile(path.join(repo, "tracked.txt"), "line1\nlater\n");
		run(["add", "tracked.txt"]);
		run(["commit", "-q", "-m", "later edit"]);
		const before = readGit(["rev-parse", "HEAD"]);

		await expect(dropCommit(repo, middle)).rejects.toThrow(/could not apply|CONFLICT/);

		expect(await exists(path.join(repo, ".git", "rebase-merge"))).toBe(false);
		expect(readGit(["rev-parse", "HEAD"])).toBe(before);
		expect(await fs.readFile(path.join(repo, "tracked.txt"), "utf8")).toBe("line1\nlater\n");
	});

	it("fast-forwards a branch when rebasing onto its descendant", async () => {
		const initial = readGit(["rev-parse", "HEAD"]);
		run(["branch", "topic", initial]);
		await fs.writeFile(path.join(repo, "main-next.txt"), "next\n");
		run(["add", "main-next.txt"]);
		run(["commit", "-q", "-m", "main next"]);
		const mainHead = readGit(["rev-parse", "HEAD"]);
		run(["checkout", "-q", "topic"]);

		await rebaseOnto(repo, mainHead);

		expect(readGit(["rev-parse", "topic"])).toBe(mainHead);
		expect(readGit(["branch", "--show-current"])).toBe("topic");
	});
});

describe("git graph working-tree mutations", () => {
	it("stashes tracked and untracked changes with a message", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "changed\n");
		await fs.writeFile(path.join(repo, "untracked.txt"), "new\n");

		await stashPush(repo, "graph stash", true);

		expect((await status(repo)).entries).toEqual([]);
		expect(readGit(["stash", "list", "--format=%s"])).toContain("graph stash");
	});

	it("hard-resets tracked uncommitted changes", async () => {
		await fs.writeFile(path.join(repo, "tracked.txt"), "changed\n");
		run(["add", "tracked.txt"]);

		await resetUncommitted(repo, "hard");

		expect(await fs.readFile(path.join(repo, "tracked.txt"), "utf8")).toBe("line1\nline2\n");
		expect((await status(repo)).entries).toEqual([]);
	});

	it("cleans files without directories unless directory removal is requested", async () => {
		await fs.writeFile(path.join(repo, "loose.txt"), "loose\n");
		await fs.mkdir(path.join(repo, "untracked-dir"));
		await fs.writeFile(path.join(repo, "untracked-dir", "nested.txt"), "nested\n");

		await cleanUntracked(repo, false);
		expect(await exists(path.join(repo, "loose.txt"))).toBe(false);
		expect(await exists(path.join(repo, "untracked-dir", "nested.txt"))).toBe(true);

		await cleanUntracked(repo, true);
		expect(await exists(path.join(repo, "untracked-dir"))).toBe(false);
	});

	it("pulls a branch from a file remote", async () => {
		const bare = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-git-pull-remote-"));
		const publisher = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-git-publisher-"));
		try {
			readGit(["init", "--bare", "-q", bare]);
			run(["remote", "add", "origin", `file://${bare}`]);
			run(["push", "-q", "-u", "origin", "main"]);
			execFileSync("git", ["clone", "-q", "-b", "main", `file://${bare}`, publisher]);
			execFileSync("git", ["config", "user.name", "publisher"], { cwd: publisher });
			execFileSync("git", ["config", "user.email", "publisher@example.com"], { cwd: publisher });
			await fs.writeFile(path.join(publisher, "remote-change.txt"), "from remote\n");
			execFileSync("git", ["add", "remote-change.txt"], { cwd: publisher });
			execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "remote change"], {
				cwd: publisher,
			});
			execFileSync("git", ["push", "-q", "origin", "main"], { cwd: publisher });

			await pull(repo, "origin", "main");

			expect(await fs.readFile(path.join(repo, "remote-change.txt"), "utf8")).toBe("from remote\n");
		} finally {
			await fs.rm(bare, { recursive: true, force: true });
			await fs.rm(publisher, { recursive: true, force: true });
		}
	});
});
