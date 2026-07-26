import { describe, expect, it } from "bun:test";
import { parseBlamePorcelain, parseFileLog } from "./git-service";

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
