import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getDashboardStats } from "@oh-my-pi/omp-stats/aggregator";
import { initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-account-");

const USAGE = {
	input: 100,
	output: 50,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 150,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
};

function assistantEntry(id: string, timestamp: number): string {
	return JSON.stringify({
		type: "message",
		id,
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-fable-5",
			content: [{ type: "text", text: "hi" }],
			usage: USAGE,
			timestamp,
			stopReason: "stop",
		},
	});
}

function accountChangeEntry(id: string, account: { provider: string; accountId?: string; email?: string }): string {
	return JSON.stringify({ type: "account_change", id, timestamp: "2026-07-12T00:00:00.000Z", ...account });
}

async function writeSession(lines: string[]): Promise<string> {
	const dir = path.join(getSessionsDir(), "--tmp--account");
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, "session.jsonl");
	await Bun.write(file, `${lines.join("\n")}\n`);
	return file;
}

describe("account attribution", () => {
	it("stamps the most-recent account onto subsequent assistant messages", async () => {
		const file = await writeSession([
			assistantEntry("a0", 1752000000000),
			accountChangeEntry("c1", { provider: "anthropic", accountId: "acct-1", email: "alice@example.com" }),
			assistantEntry("a1", 1752000001000),
			accountChangeEntry("c2", { provider: "anthropic", accountId: "acct-2" }),
			assistantEntry("a2", 1752000002000),
		]);

		const result = await parseSessionFile(file);
		const byId = new Map(result.stats.map(s => [s.entryId, s]));
		// Requests before the first account_change carry no account.
		expect(byId.get("a0")).toMatchObject({ account: null, accountEmail: null });
		expect(byId.get("a1")).toMatchObject({ account: "acct-1", accountEmail: "alice@example.com" });
		// An account_change without an email attributes the id but leaves the label blank.
		expect(byId.get("a2")).toMatchObject({ account: "acct-2", accountEmail: null });
	});

	it("carries the account across an incremental re-parse", async () => {
		const file = await writeSession([
			accountChangeEntry("c1", { provider: "anthropic", accountId: "acct-1", email: "alice@example.com" }),
			assistantEntry("a0", 1752000000000),
		]);
		const first = await parseSessionFile(file);
		expect(first.stats).toHaveLength(1);

		await fs.appendFile(file, `${assistantEntry("a1", 1752000001000)}\n`);
		const second = await parseSessionFile(file, first.newOffset);
		expect(second.stats).toHaveLength(1);
		// scanLastAccount recovers the pre-offset account so the appended turn stays attributed.
		expect(second.stats[0]).toMatchObject({ entryId: "a1", account: "acct-1", accountEmail: "alice@example.com" });
	});
});

describe("byAccount rollup", () => {
	it("rolls up named and unnamed accounts and excludes account-less rows", async () => {
		const file = await writeSession([
			assistantEntry("a0", 1752000000000),
			accountChangeEntry("c1", { provider: "anthropic", accountId: "acct-1", email: "alice@example.com" }),
			assistantEntry("a1", 1752000001000),
			accountChangeEntry("c2", { provider: "anthropic", accountId: "acct-2" }),
			assistantEntry("a2", 1752000002000),
		]);
		const result = await parseSessionFile(file);
		await initDb();
		insertMessageStats(result.stats);

		const stats = await getDashboardStats("all");
		// All three requests count in the overall total, including the account-less one.
		expect(stats.overall.totalRequests).toBe(3);
		// Only the two account-bearing rows appear; the null-account message is excluded.
		const accounts = new Map(stats.byAccount.map(a => [a.accountId, a]));
		expect(accounts.size).toBe(2);
		expect(accounts.get("acct-1")).toMatchObject({
			email: "alice@example.com",
			provider: "anthropic",
			totalRequests: 1,
		});
		expect(accounts.get("acct-2")).toMatchObject({ email: null, provider: "anthropic", totalRequests: 1 });
	});

	it("filters every other rollup to the requested account but keeps byAccount full", async () => {
		const file = await writeSession([
			accountChangeEntry("c1", { provider: "anthropic", accountId: "acct-1", email: "alice@example.com" }),
			assistantEntry("a1", 1752000001000),
			accountChangeEntry("c2", { provider: "anthropic", accountId: "acct-2", email: "bob@example.com" }),
			assistantEntry("a2", 1752000002000),
		]);
		const result = await parseSessionFile(file);
		await initDb();
		insertMessageStats(result.stats);

		const filtered = await getDashboardStats("all", "acct-1");
		expect(filtered.overall.totalRequests).toBe(1);
		expect(filtered.byModel.reduce((sum, model) => sum + model.totalRequests, 0)).toBe(1);
		// byAccount stays the full list so the desktop's account dropdown is stable under a filter.
		expect(filtered.byAccount.map(a => a.accountId).sort()).toEqual(["acct-1", "acct-2"]);
	});
});
