import { beforeAll, describe, expect, it } from "bun:test";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { renderSegment } from "../src/modes/components/status-line/segments";
import type { SegmentContext } from "../src/modes/components/status-line/types";
import { initTheme } from "../src/modes/theme/theme";
import { UsageCache } from "../src/usage-cache";

beforeAll(async () => {
	await initTheme();
});

// Strip ANSI escapes so assertions describe what the user sees, not the
// color codes wrapping it. The segment is colored — the test only cares
// about the textual payload.
function stripAnsi(s: string): string {
	// eslint-disable-next-line no-control-regex
	return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function makeCtx(opts: {
	provider?: string | undefined;
	modelId?: string;
	usageCache?: UsageCache;
	quota?: { showReset?: boolean };
	activeIdentity?: { accountId?: string; email?: string; orgId?: string };
}): SegmentContext {
	return {
		session: {
			state: opts.provider ? { model: { provider: opts.provider, id: opts.modelId } } : {},
			sessionId: "session-1",
			isFastModeEnabled: () => false,
			modelRegistry: {
				isUsingOAuth: () => false,
				authStorage: {
					getOAuthAccountIdentity: () => opts.activeIdentity,
				},
			},
			sessionManager: undefined,
		} as unknown as SegmentContext["session"],
		activeRepo: null,
		width: 120,
		options: opts.quota ? { quota: opts.quota } : {},
		planMode: null,
		prewalk: null,
		loopMode: null,
		collab: null,
		vibeMode: null,
		usageStats: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			orchestrationInput: 0,
			orchestrationOutput: 0,
			orchestrationCacheRead: 0,
			premiumRequests: 0,
			cost: 0,
			tokensPerSecond: null,
		},
		contextPercent: 0,
		contextTokens: 0,
		contextWindow: 0,
		autoCompactEnabled: false,
		compactionSpeculation: "idle",
		speculationBlinkOn: true,
		subagentCount: 0,
		compactThinkingLevel: false,
		activeMs: 0,
		worktree: null,
		git: { branch: null, status: null, pr: null },
		goalMode: null,
		usage: null,
		usageCache: opts.usageCache,
	};
}

function cacheFromReports(reports: UsageReport[]): UsageCache {
	const cache = new UsageCache(async () => reports);
	// Force-populate the cache synchronously by priming.
	return cache;
}

async function primedCache(reports: UsageReport[]): Promise<UsageCache> {
	const cache = cacheFromReports(reports);
	await cache.prime();
	return cache;
}

function anthropicReport(opts: {
	fiveHourPct?: number;
	sevenDayPct?: number;
	sevenDayOpusPct?: number;
	sevenDayFablePct?: number;
	resetsAt?: number;
}): UsageReport {
	const limits = [];
	if (opts.fiveHourPct !== undefined) {
		limits.push({
			id: "anthropic:5h",
			label: "Claude 5 Hour",
			scope: { provider: "anthropic" as const, windowId: "5h" },
			window: { id: "5h", label: "5 Hour", resetsAt: opts.resetsAt },
			amount: { unit: "percent" as const, usedFraction: opts.fiveHourPct },
		});
	}
	if (opts.sevenDayPct !== undefined) {
		limits.push({
			id: "anthropic:7d",
			label: "Claude 7 Day",
			scope: { provider: "anthropic" as const, windowId: "7d" },
			window: { id: "7d", label: "7 Day", resetsAt: opts.resetsAt },
			amount: { unit: "percent" as const, usedFraction: opts.sevenDayPct },
		});
	}
	if (opts.sevenDayOpusPct !== undefined) {
		limits.push({
			id: "anthropic:7d:opus",
			label: "Claude 7 Day (Opus)",
			scope: { provider: "anthropic" as const, windowId: "7d", tier: "opus" },
			window: { id: "7d", label: "7 Day", resetsAt: opts.resetsAt },
			amount: { unit: "percent" as const, usedFraction: opts.sevenDayOpusPct },
		});
	}
	if (opts.sevenDayFablePct !== undefined) {
		limits.push({
			id: "anthropic:7d:fable",
			label: "Claude 7 Day (Fable)",
			scope: { provider: "anthropic" as const, windowId: "7d", tier: "fable" },
			window: { id: "7d", label: "7 Day", resetsAt: opts.resetsAt },
			amount: { unit: "percent" as const, usedFraction: opts.sevenDayFablePct },
		});
	}
	return { provider: "anthropic", fetchedAt: Date.now(), limits };
}

describe("status line quota segment", () => {
	it("hides when no usage cache is provided", () => {
		const rendered = renderSegment("quota", makeCtx({ provider: "anthropic" }));
		expect(rendered.visible).toBe(false);
		expect(rendered.content).toBe("");
	});

	it("hides when the session has no active model", async () => {
		const cache = await primedCache([anthropicReport({ fiveHourPct: 0.2 })]);
		const rendered = renderSegment("quota", makeCtx({ usageCache: cache }));
		expect(rendered.visible).toBe(false);
	});

	it("hides when no report matches the active provider", async () => {
		const cache = await primedCache([anthropicReport({ fiveHourPct: 0.2 })]);
		const rendered = renderSegment("quota", makeCtx({ provider: "openai-codex", usageCache: cache }));
		expect(rendered.visible).toBe(false);
	});

	it("renders the active account's quota when multiple accounts share a provider", async () => {
		const cache = await primedCache([
			{
				...anthropicReport({ fiveHourPct: 0 }),
				metadata: { email: "other@example.test", accountId: "account-other", orgId: "org-other" },
			},
			{
				...anthropicReport({ fiveHourPct: 0.22 }),
				metadata: { email: "active@example.test", accountId: "account-active", orgId: "org-active" },
			},
		]);
		const rendered = renderSegment(
			"quota",
			makeCtx({
				provider: "anthropic",
				usageCache: cache,
				quota: { showReset: false },
				activeIdentity: {
					email: "active@example.test",
					accountId: "account-active",
					orgId: "org-active",
				},
			}),
		);

		expect(stripAnsi(rendered.content)).toContain("5h 22%");
	});

	it("renders one bar per window, shorter window first", async () => {
		const cache = await primedCache([anthropicReport({ fiveHourPct: 0.23, sevenDayPct: 0.41 })]);
		const rendered = renderSegment(
			"quota",
			makeCtx({ provider: "anthropic", usageCache: cache, quota: { showReset: false } }),
		);
		expect(rendered.visible).toBe(true);
		const text = stripAnsi(rendered.content);
		expect(text).toContain("5h 23%");
		expect(text).toContain("7d 41%");
		expect(text.indexOf("5h")).toBeLessThan(text.indexOf("7d"));
	});

	it("hides tier-scoped buckets that don't match the active model", async () => {
		// Anthropic emits anthropic:7d (shared) plus per-model weekly rows
		// (anthropic:7d:opus). An Opus cap is irrelevant pressure for a Fable
		// session — the segment must show only the shared 7d bar, not the
		// worst-of collapse that used to inflate it.
		const cache = await primedCache([anthropicReport({ fiveHourPct: 0.1, sevenDayPct: 0.3, sevenDayOpusPct: 0.82 })]);
		const rendered = renderSegment(
			"quota",
			makeCtx({ provider: "anthropic", modelId: "claude-fable-5", usageCache: cache, quota: { showReset: false } }),
		);
		const text = stripAnsi(rendered.content);
		expect(text).toContain("7d 30%");
		expect(text).not.toContain("82%");
		expect(text.match(/7d /g)?.length).toBe(1);
	});

	it("hides tier-scoped buckets when the active model has no parseable family", async () => {
		const cache = await primedCache([anthropicReport({ sevenDayPct: 0.3, sevenDayFablePct: 0.82 })]);
		const rendered = renderSegment(
			"quota",
			makeCtx({ provider: "anthropic", usageCache: cache, quota: { showReset: false } }),
		);
		const text = stripAnsi(rendered.content);
		expect(text).toContain("7d 30%");
		expect(text).not.toContain("fable");
	});

	it("surfaces the tier-scoped bucket matching the active model as its own bar", async () => {
		const cache = await primedCache([
			anthropicReport({ fiveHourPct: 0.1, sevenDayPct: 0.3, sevenDayFablePct: 0.82 }),
		]);
		const rendered = renderSegment(
			"quota",
			makeCtx({ provider: "anthropic", modelId: "claude-fable-5", usageCache: cache, quota: { showReset: false } }),
		);
		const text = stripAnsi(rendered.content);
		expect(text).toContain("7d 30%");
		expect(text).toContain("7d:fable 82%");
		// Tier entry sorts directly after its parent window.
		expect(text.indexOf("7d 30%")).toBeLessThan(text.indexOf("7d:fable 82%"));
		expect(text.indexOf("5h")).toBeLessThan(text.indexOf("7d 30%"));
	});

	it("appends a countdown to the worst window's reset by default", async () => {
		const now = Date.now();
		// Reset in ~90 min, plus a sub-minute slack so the floored countdown is a
		// stable "1h30m" despite the few ms that elapse between capturing `now`
		// and renderSegment reading Date.now().
		const cache = await primedCache([
			anthropicReport({ fiveHourPct: 0.5, sevenDayPct: 0.9, resetsAt: now + 90 * 60_000 + 30_000 }),
		]);
		const rendered = renderSegment("quota", makeCtx({ provider: "anthropic", usageCache: cache }));
		const text = stripAnsi(rendered.content);
		// ~90 minutes remaining → "1h30m"
		expect(text).toMatch(/1h30m/);
	});

	it("omits the countdown when showReset is false", async () => {
		const cache = await primedCache([
			anthropicReport({ fiveHourPct: 0.5, sevenDayPct: 0.9, resetsAt: Date.now() + 60_000 }),
		]);
		const rendered = renderSegment(
			"quota",
			makeCtx({ provider: "anthropic", usageCache: cache, quota: { showReset: false } }),
		);
		const text = stripAnsi(rendered.content);
		expect(text).not.toMatch(/\dm$/);
		expect(text).not.toMatch(/\dh$/);
	});

	it("falls back to label when window id is non-numeric (e.g. monthly)", async () => {
		const cache = await primedCache([
			{
				provider: "github-copilot",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "github-copilot:premium",
						label: "Premium Requests",
						scope: { provider: "github-copilot" as const, windowId: "monthly" },
						window: { id: "monthly", label: "Monthly" },
						amount: { unit: "requests" as const, used: 73, limit: 100, usedFraction: 0.73 },
					},
				],
			},
		]);
		const rendered = renderSegment(
			"quota",
			makeCtx({ provider: "github-copilot", usageCache: cache, quota: { showReset: false } }),
		);
		const text = stripAnsi(rendered.content);
		expect(text).toContain("Monthly 73%");
	});

	it("hides when no limit has computable utilisation", async () => {
		const cache = await primedCache([
			{
				provider: "anthropic",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "anthropic:5h",
						label: "Claude 5 Hour",
						scope: { provider: "anthropic" as const, windowId: "5h" },
						window: { id: "5h", label: "5 Hour" },
						amount: { unit: "percent" as const }, // no fraction, no used/limit
					},
				],
			},
		]);
		const rendered = renderSegment("quota", makeCtx({ provider: "anthropic", usageCache: cache }));
		expect(rendered.visible).toBe(false);
	});

	it("returns undefined report when cache is expired", async () => {
		// Use the cache's injectable clock instead of real time so we can
		// jump past the default TTL deterministically.
		let mockNow = 1_000_000;
		const cache = new UsageCache(async () => [anthropicReport({ fiveHourPct: 0.42 })], {
			now: () => mockNow,
		});
		await cache.prime();
		expect(cache.getReport("anthropic")).toBeDefined();

		// Jump well past the default TTL (60s).
		mockNow += 10 * 60_000;
		expect(cache.getReport("anthropic")).toBeUndefined();

		const rendered = renderSegment("quota", makeCtx({ provider: "anthropic", usageCache: cache }));
		expect(rendered.visible).toBe(false);
	});
});
