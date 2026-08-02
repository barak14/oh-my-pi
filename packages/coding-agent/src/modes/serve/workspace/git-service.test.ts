import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
	applyPatch,
	configSetUser,
	configUser,
	log,
	parseBlamePorcelain,
	parseFileLog,
	remoteAdd,
	remoteList,
	remoteRemove,
	remoteSetUrl,
} from "./git-service";

const execFileAsync = promisify(execFile);

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";
const ZERO_SHA = "0000000000000000000000000000000000000000";

function blameMetadata(author: string, email: string, epochSeconds: number, summary: string): string {
	return [
		`author ${author}`,
		`author-mail <${email}>`,
		`author-time ${epochSeconds}`,
		"author-tz +0000",
		`summary ${summary}`,
		"filename src/file.ts",
	].join("\n");
}

function fileLogRecord(
	hash: string,
	parents: string,
	author: string,
	email: string,
	epochSeconds: number,
	subject: string,
): string {
	return [hash, parents, author, email, String(epochSeconds), subject].join("\x1f");
}

describe("parseBlamePorcelain", () => {
	it("merges adjacent lines from the same commit into a run", () => {
		const raw = [
			`${SHA_A} 10 1 2`,
			blameMetadata("Ada Lovelace", "ada@example.com", 1_700_000_000, "Add first lines"),
			"\tfirst",
			`${SHA_A} 11 2`,
			"\tsecond",
			`${SHA_B} 20 3 1`,
			blameMetadata("Grace Hopper", "grace@example.com", 1_700_000_100, "Add third line"),
			"\tthird",
		].join("\n");

		expect(parseBlamePorcelain(raw)).toEqual([
			{
				sha: SHA_A,
				author: "Ada Lovelace",
				email: "ada@example.com",
				date: 1_700_000_000_000,
				summary: "Add first lines",
				startLine: 1,
				lineCount: 2,
			},
			{
				sha: SHA_B,
				author: "Grace Hopper",
				email: "grace@example.com",
				date: 1_700_000_100_000,
				summary: "Add third line",
				startLine: 3,
				lineCount: 1,
			},
		]);
	});

	it("reuses cached metadata when a commit appears again later", () => {
		const raw = [
			`${SHA_A} 1 1 1`,
			blameMetadata("Ada Lovelace", "ada@example.com", 1_700_000_000, "Initial version"),
			"\tone",
			`${SHA_B} 1 2 1`,
			blameMetadata("Grace Hopper", "grace@example.com", 1_700_000_100, "Edit middle"),
			"\ttwo",
			`${SHA_A} 3 3 1`,
			"\tthree",
		].join("\n");

		expect(parseBlamePorcelain(raw)[2]).toEqual({
			sha: SHA_A,
			author: "Ada Lovelace",
			email: "ada@example.com",
			date: 1_700_000_000_000,
			summary: "Initial version",
			startLine: 3,
			lineCount: 1,
		});
	});

	it("preserves the all-zero sha for adjacent uncommitted lines", () => {
		const raw = [
			`${ZERO_SHA} 2 1 2`,
			blameMetadata("Not Committed Yet", "not.committed.yet", 1_700_000_200, "Worktree version"),
			"\tpending one",
			`${ZERO_SHA} 3 2`,
			"\tpending two",
		].join("\n");

		expect(parseBlamePorcelain(raw)).toEqual([
			{
				sha: ZERO_SHA,
				author: "Not Committed Yet",
				email: "not.committed.yet",
				date: 1_700_000_200_000,
				summary: "Worktree version",
				startLine: 1,
				lineCount: 2,
			},
		]);
	});
});

describe("parseFileLog", () => {
	it("uses each record's historical path when following a rename", () => {
		const raw = [
			fileLogRecord(SHA_C, SHA_B, "Lin Chen", "lin@example.com", 1_700_000_200, "Rename file"),
			"\0\nsrc/current.ts\0",
			fileLogRecord(SHA_B, SHA_A, "Lin Chen", "lin@example.com", 1_700_000_100, "Create file"),
			"\0\nsrc/historical.ts\0",
		].join("");

		expect(parseFileLog(raw, "src/current.ts")).toEqual([
			{
				hash: SHA_C,
				parents: [SHA_B],
				author: "Lin Chen",
				email: "lin@example.com",
				date: 1_700_000_200_000,
				subject: "Rename file",
				path: "src/current.ts",
			},
			{
				hash: SHA_B,
				parents: [SHA_A],
				author: "Lin Chen",
				email: "lin@example.com",
				date: 1_700_000_100_000,
				subject: "Create file",
				path: "src/historical.ts",
			},
		]);
	});

	it("falls back to the requested path when a merge record lists no names", () => {
		const raw = [
			fileLogRecord(SHA_C, `${SHA_A} ${SHA_B}`, "Merge Bot", "merge@example.com", 1_700_000_300, "Merge"),
			"\0",
			fileLogRecord(SHA_B, SHA_A, "Lin Chen", "lin@example.com", 1_700_000_200, "Previous"),
			"\0\nsrc/current.ts\0",
		].join("");

		const commits = parseFileLog(raw, "src/current.ts");
		expect(commits[0]).toEqual({
			hash: SHA_C,
			parents: [SHA_A, SHA_B],
			author: "Merge Bot",
			email: "merge@example.com",
			date: 1_700_000_300_000,
			subject: "Merge",
			path: "src/current.ts",
		});
	});

	it("converts author time from epoch seconds to milliseconds", () => {
		const raw = `${fileLogRecord(SHA_A, "", "Ada Lovelace", "ada@example.com", 1_234_567_890, "Initial")}\0\nsrc/file.ts\0`;
		expect(parseFileLog(raw, "src/file.ts")[0]?.date).toBe(1_234_567_890_000);
	});
});

describe("applyPatch", () => {
	const run = async (cwd: string, ...args: string[]) => {
		const { stdout } = await execFileAsync("git", args, { cwd });
		return stdout;
	};

	async function tempRepo(): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-apply-test-"));
		await run(dir, "init", "-q", "-b", "main");
		await run(dir, "config", "user.email", "test@example.com");
		await run(dir, "config", "user.name", "Test");
		await fs.writeFile(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
		await run(dir, "add", ".");
		await run(dir, "commit", "-q", "-m", "init");
		return dir;
	}

	it("stages only the patched hunk, leaving the worktree untouched", async () => {
		const dir = await tempRepo();
		try {
			// Worktree edit changes two lines; the patch stages only the first.
			await fs.writeFile(path.join(dir, "a.txt"), "ONE\ntwo\nTHREE\n");
			const patch = [
				"diff --git a/a.txt b/a.txt",
				"--- a/a.txt",
				"+++ b/a.txt",
				"@@ -1,3 +1,3 @@",
				"-one",
				"+ONE",
				" two",
				" three",
				"",
			].join("\n");
			await applyPatch(dir, patch);
			const staged = await run(dir, "diff", "--cached");
			expect(staged).toContain("+ONE");
			expect(staged).not.toContain("THREE");
			// The remaining worktree-only change survives.
			const unstaged = await run(dir, "diff");
			expect(unstaged).toContain("+THREE");
			expect(await fs.readFile(path.join(dir, "a.txt"), "utf8")).toBe("ONE\ntwo\nTHREE\n");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("reverse-applies to unstage a hunk without touching the worktree", async () => {
		const dir = await tempRepo();
		try {
			await fs.writeFile(path.join(dir, "a.txt"), "ONE\ntwo\nthree\n");
			await run(dir, "add", "a.txt");
			const patch = [
				"diff --git a/a.txt b/a.txt",
				"--- a/a.txt",
				"+++ b/a.txt",
				"@@ -1,3 +1,3 @@",
				"-one",
				"+ONE",
				" two",
				" three",
				"",
			].join("\n");
			await applyPatch(dir, patch, { reverse: true });
			expect(await run(dir, "diff", "--cached")).toBe("");
			expect(await fs.readFile(path.join(dir, "a.txt"), "utf8")).toBe("ONE\ntwo\nthree\n");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects an empty patch", async () => {
		const dir = await tempRepo();
		try {
			await expect(applyPatch(dir, "  \n")).rejects.toThrow("patch must not be empty");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("config user + remotes", () => {
	const run = async (cwd: string, ...args: string[]) => {
		const { stdout } = await execFileAsync("git", args, { cwd });
		return stdout;
	};

	let repo: string;
	let savedGlobalConfig: string | undefined;

	beforeEach(async () => {
		repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-config-test-"));
		await run(repo, "init", "-q", "-b", "main");
		// The service inherits process.env, so pointing git's global scope at a
		// file this suite owns makes the local→global fallback deterministic
		// regardless of the machine's real ~/.gitconfig.
		savedGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
		const globalConfig = path.join(repo, "global-gitconfig");
		await fs.writeFile(globalConfig, "");
		process.env.GIT_CONFIG_GLOBAL = globalConfig;
	});

	afterEach(async () => {
		if (savedGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = savedGlobalConfig;
		await fs.rm(repo, { recursive: true, force: true });
	});

	it("reports a null identity when neither scope sets one", async () => {
		expect(await configUser(repo)).toEqual({
			userName: null,
			userEmail: null,
			nameScope: null,
			emailScope: null,
		});
	});

	it("round-trips a local identity through configSetUser", async () => {
		await configSetUser(repo, { name: "Test User", email: "test@example.com" });
		expect(await configUser(repo)).toEqual({
			userName: "Test User",
			userEmail: "test@example.com",
			nameScope: "local",
			emailScope: "local",
		});
	});

	it("falls back to the global scope independently per key", async () => {
		await run(repo, "config", "--global", "user.name", "Global User");
		await run(repo, "config", "--global", "user.email", "global@example.com");
		await configSetUser(repo, { email: "local@example.com" });
		expect(await configUser(repo)).toEqual({
			userName: "Global User",
			userEmail: "local@example.com",
			nameScope: "global",
			emailScope: "local",
		});
	});

	it("rejects empty identity writes", async () => {
		await expect(configSetUser(repo, { name: "  " })).rejects.toThrow("user.name must not be empty");
		await expect(configSetUser(repo, { email: "" })).rejects.toThrow("user.email must not be empty");
		await expect(configSetUser(repo, {})).rejects.toThrow("nothing to set");
	});

	it("adds, lists, rewrites, and removes remotes", async () => {
		await remoteAdd(repo, "origin", "https://example.com/repo.git");
		expect(await remoteList(repo)).toEqual([
			{ name: "origin", fetchUrl: "https://example.com/repo.git", pushUrl: "https://example.com/repo.git" },
		]);
		await remoteSetUrl(repo, "origin", "git@example.com:repo.git", true);
		expect(await remoteList(repo)).toEqual([
			{ name: "origin", fetchUrl: "https://example.com/repo.git", pushUrl: "git@example.com:repo.git" },
		]);
		await remoteSetUrl(repo, "origin", "https://example.com/moved.git");
		const [origin] = await remoteList(repo);
		expect(origin?.fetchUrl).toBe("https://example.com/moved.git");
		expect(origin?.pushUrl).toBe("git@example.com:repo.git");
		await remoteRemove(repo, "origin");
		expect(await remoteList(repo)).toEqual([]);
	});

	it("rejects invalid remote names and empty urls before shelling out", async () => {
		await expect(remoteAdd(repo, "bad name", "https://example.com/x.git")).rejects.toThrow("invalid remote name");
		await expect(remoteRemove(repo, "../escape")).rejects.toThrow("invalid remote name");
		await expect(remoteSetUrl(repo, "origin", "   ")).rejects.toThrow("remote url must not be empty");
		await expect(remoteAdd(repo, "origin", "")).rejects.toThrow("remote url must not be empty");
	});
});

describe("log traversal options", () => {
	let repo = "";

	const run = async (cwd: string, args: string[], at?: { author: number; commit: number }) => {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			env: at
				? {
						...process.env,
						GIT_AUTHOR_DATE: `@${at.author} +0000`,
						GIT_COMMITTER_DATE: `@${at.commit} +0000`,
					}
				: process.env,
		});
		return stdout;
	};
	const commit = async (name: string, at: { author: number; commit: number }) => {
		await fs.writeFile(path.join(repo, `${name}.txt`), `${name}\n`);
		await run(repo, ["add", "."]);
		await run(repo, ["commit", "-q", "-m", name], at);
	};
	const subjects = async (options: Parameters<typeof log>[1]) =>
		(await log(repo, options)).map(entry => entry.subject);

	beforeEach(async () => {
		repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-log-test-"));
		await run(repo, ["init", "-q", "-b", "main"]);
		await run(repo, ["config", "user.email", "test@example.com"]);
		await run(repo, ["config", "user.name", "Test"]);
	});

	afterEach(async () => {
		await fs.rm(repo, { recursive: true, force: true });
	});

	/**
	 * base ─ a1 ─ a2 ─ merge     side b1 branches off base and merges in.
	 * Commit times: a1 200, b1 300, a2 400, merge 500.
	 * Author times: a1 200, b1 450, a2 400, merge 500 — so b1 sorts after a2
	 * by author time but before it by commit time.
	 */
	async function buildForkedHistory(): Promise<void> {
		await commit("base", { author: 100, commit: 100 });
		await run(repo, ["branch", "side"]);
		await commit("a1", { author: 200, commit: 200 });
		await run(repo, ["checkout", "-q", "side"]);
		await commit("b1", { author: 450, commit: 300 });
		await run(repo, ["checkout", "-q", "main"]);
		await commit("a2", { author: 400, commit: 400 });
		await run(repo, ["merge", "-q", "--no-ff", "-m", "merge", "side"], { author: 500, commit: 500 });
	}

	it("groups a branch's commits under topo order but interleaves them by commit time under date order", async () => {
		await buildForkedHistory();

		const topo = await subjects({ maxCount: 20, order: "topo" });
		const date = await subjects({ maxCount: 20, order: "date" });

		// Topological traversal never splits one line of history…
		expect(Math.abs(topo.indexOf("a1") - topo.indexOf("a2"))).toBe(1);
		// …while commit-time order drops b1 (300) between a2 (400) and a1 (200).
		expect(date).toEqual(["merge", "a2", "b1", "a1", "base"]);
	});

	it("sorts by author time when asked, which reorders commits the committer wrote later", async () => {
		await buildForkedHistory();

		// b1 was committed before a2 but authored after it.
		expect(await subjects({ maxCount: 20, order: "author-date" })).toEqual(["merge", "b1", "a2", "a1", "base"]);
	});

	it("defaults to topological order when none is given", async () => {
		await buildForkedHistory();

		expect(await subjects({ maxCount: 20 })).toEqual(await subjects({ maxCount: 20, order: "topo" }));
	});

	it("follows only the first parent of a merge when traversing one tip", async () => {
		await buildForkedHistory();

		const wholeBranch = await subjects({ maxCount: 20, refs: ["main"] });
		const firstParentOnly = await subjects({ maxCount: 20, refs: ["main"], firstParent: true });

		expect(wholeBranch).toContain("b1");
		expect(firstParentOnly).toEqual(["merge", "a2", "a1", "base"]);
	});

	it("still lists a merged branch's commits when that branch is its own traversal tip", async () => {
		await buildForkedHistory();

		// "Show All" adds --branches, so `side` is a tip in its own right and
		// first-parent traversal from it cannot hide b1.
		expect(await subjects({ maxCount: 20, firstParent: true })).toContain("b1");
	});

	it("surfaces commits no ref reaches once reflog tips are added", async () => {
		await commit("base", { author: 100, commit: 100 });
		await commit("orphan", { author: 200, commit: 200 });
		await run(repo, ["reset", "-q", "--hard", "HEAD~1"]);

		expect(await subjects({ maxCount: 20 })).toEqual(["base"]);
		expect(await subjects({ maxCount: 20, reflog: true })).toContain("orphan");
	});
});
