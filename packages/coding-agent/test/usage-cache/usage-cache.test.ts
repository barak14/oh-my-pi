/**
 * Phase 2 contract tests for B5 usage cache.
 *
 * Critical contracts the resolver depends on:
 *
 * - Fetch failure → `undefined` from `getProviderUtilization`. The
 *   resolver MUST NOT penalise a provider on `undefined` — this is
 *   the surprise-unavailability mitigation (R3 in the plan).
 * - Concurrent calls coalesce into one in-flight fetch.
 * - Stale cache (past TTL) returns `undefined` until next refresh.
 * - Failed refresh does not poison a previously-good cache; the prior
 *   report continues to serve until TTL expires, then becomes
 *   `undefined`.
 * - Bucket-key matching works against the actual `limit.id` shapes
 *   emitted by `packages/ai/src/usage/*.ts` fetchers
 *   (`anthropic:7d:opus`, `openai-codex:primary`, etc.).
 * - Per-bucket threshold overrides from settings beat defaults.
 * - Tier per provider = highest tier any bucket has crossed.
 */

import { describe, expect, it, mock } from "bun:test";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveBucketThresholds, resolveRouting, tierFor, UsageCache } from "@oh-my-pi/pi-coding-agent/usage-cache";

// ────────────────────────────────────────────────────────────────────────────
// Test fixtures — match the real `limit.id` shapes from packages/ai/src/usage/
// ────────────────────────────────────────────────────────────────────────────

function claudeReport(opts: {
	fiveHourPct?: number;
	sevenDayPct?: number;
	sevenDayOpusPct?: number;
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
			scope: { provider: "anthropic" as const, windowId: "7d", tier: "Opus" },
			window: { id: "7d", label: "7 Day", resetsAt: opts.resetsAt },
			amount: { unit: "percent" as const, usedFraction: opts.sevenDayOpusPct },
		});
	}
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits,
	};
}

function codexReport(opts: { primaryPct?: number; secondaryPct?: number }): UsageReport {
	const limits = [];
	if (opts.primaryPct !== undefined) {
		limits.push({
			id: "openai-codex:primary",
			label: "5 Hour Window",
			scope: { provider: "openai-codex" as const, windowId: "5h", shared: true },
			window: { id: "5h", label: "5 Hour" },
			amount: { unit: "percent" as const, usedFraction: opts.primaryPct },
		});
	}
	if (opts.secondaryPct !== undefined) {
		limits.push({
			id: "openai-codex:secondary",
			label: "Weekly Window",
			scope: { provider: "openai-codex" as const, windowId: "1w", shared: true },
			window: { id: "1w", label: "Weekly" },
			amount: { unit: "percent" as const, usedFraction: opts.secondaryPct },
		});
	}
	return {
		provider: "openai-codex",
		fetchedAt: Date.now(),
		limits,
	};
}

// ────────────────────────────────────────────────────────────────────────────
// computeWorstBucket / tier resolution
// ────────────────────────────────────────────────────────────────────────────

describe("UsageCache — bucket math", () => {
	it("picks the worst bucket across a provider's limits", async () => {
		const cache = new UsageCache(async () => [
			claudeReport({ fiveHourPct: 0.45, sevenDayPct: 0.78, sevenDayOpusPct: 0.92 }),
		]);
		await cache.prime();

		const util = cache.getProviderUtilization("anthropic");
		expect(util?.worstBucketPct).toBe(0.92);
		expect(util?.worstBucketId).toBe("anthropic:7d:opus");
	});

	it("clamps usedFraction to 0..1", async () => {
		// Some providers report >100% when overage is allowed.
		const cache = new UsageCache(async () => [claudeReport({ fiveHourPct: 1.42 })]);
		await cache.prime();
		expect(cache.getProviderUtilization("anthropic")?.worstBucketPct).toBe(1);
	});

	it("falls back to used/limit when usedFraction absent", async () => {
		const cache = new UsageCache(async () => [
			{
				provider: "github-copilot",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "copilot:premium_interactions",
						label: "Premium Interactions",
						scope: { provider: "github-copilot" as const },
						amount: { unit: "requests" as const, used: 75, limit: 100 },
					},
				],
			},
		]);
		await cache.prime();
		expect(cache.getProviderUtilization("github-copilot")?.worstBucketPct).toBe(0.75);
	});

	it("skips buckets without computable utilisation", async () => {
		const cache = new UsageCache(async () => [
			{
				provider: "anthropic",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "anthropic:5h",
						label: "Claude 5 Hour",
						scope: { provider: "anthropic" as const },
						amount: { unit: "percent" as const }, // no fraction, no used/limit
					},
					{
						id: "anthropic:7d",
						label: "Claude 7 Day",
						scope: { provider: "anthropic" as const },
						amount: { unit: "percent" as const, usedFraction: 0.55 },
					},
				],
			},
		]);
		await cache.prime();

		const util = cache.getProviderUtilization("anthropic");
		expect(util?.worstBucketPct).toBe(0.55);
		expect(util?.worstBucketId).toBe("anthropic:7d");
	});

	it("returns undefined when no buckets have computable utilisation", async () => {
		const cache = new UsageCache(async () => [
			{
				provider: "anthropic",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "anthropic:5h",
						label: "Claude 5 Hour",
						scope: { provider: "anthropic" as const },
						amount: { unit: "percent" as const },
					},
				],
			},
		]);
		await cache.prime();
		expect(cache.getProviderUtilization("anthropic")).toBeUndefined();
	});
});

describe("UsageCache — multi-account provider routing", () => {
	it("keeps Anthropic ahead of Codex while a sibling Anthropic account has quota", async () => {
		const cache = new UsageCache(async () => [
			{
				...claudeReport({ fiveHourPct: 1, sevenDayPct: 0.39 }),
				metadata: { accountId: "work-account", email: "work@example.com" },
			},
			{
				...claudeReport({ fiveHourPct: 0.58, sevenDayPct: 0.12 }),
				metadata: { accountId: "personal-account", email: "personal@example.com" },
			},
			codexReport({ primaryPct: 0.1, secondaryPct: 0.1 }),
		]);
		await cache.prime();
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");

		const decision = resolveRouting({
			chain: ["anthropic/claude-fable-5", "openai-codex/gpt-5.3-codex"],
			settings,
			usageCache: cache,
		});

		expect(cache.getProviderUtilization("anthropic")?.worstBucketPct).toBe(0.58);
		expect(decision.chosenPattern).toBe("anthropic/claude-fable-5");
		expect(decision.diverged).toBe(false);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Cache lifecycle: hit / miss / TTL / failure / coalescing
// ────────────────────────────────────────────────────────────────────────────

describe("UsageCache — lifecycle", () => {
	it("returns undefined when the cache has never been primed", () => {
		const cache = new UsageCache(async () => null);
		expect(cache.getProviderUtilization("anthropic")).toBeUndefined();
	});

	it("returns the cached snapshot after prime()", async () => {
		const fetcher = mock(async () => [claudeReport({ fiveHourPct: 0.3 })]);
		const cache = new UsageCache(fetcher);
		await cache.prime();

		expect(cache.getProviderUtilization("anthropic")?.worstBucketPct).toBe(0.3);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("does not re-fetch within the TTL window", async () => {
		let now = 1_000_000_000;
		const fetcher = mock(async () => [claudeReport({ fiveHourPct: 0.5 })]);
		const cache = new UsageCache(fetcher, { ttlMs: 60_000, now: () => now });

		await cache.prime();
		now += 30_000; // halfway through TTL
		await cache.prime();

		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("re-fetches once the TTL has expired", async () => {
		let now = 1_000_000_000;
		const fetcher = mock(async () => [claudeReport({ fiveHourPct: 0.5 })]);
		const cache = new UsageCache(fetcher, { ttlMs: 60_000, now: () => now });

		await cache.prime();
		now += 90_000; // past TTL
		await cache.prime();

		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("returns undefined for an expired cache (treat as unknown)", async () => {
		let now = 1_000_000_000;
		const cache = new UsageCache(async () => [claudeReport({ fiveHourPct: 0.5 })], {
			ttlMs: 60_000,
			now: () => now,
		});

		await cache.prime();
		expect(cache.getProviderUtilization("anthropic")?.worstBucketPct).toBe(0.5);

		now += 90_000;
		expect(cache.getProviderUtilization("anthropic")).toBeUndefined();
	});

	it("treats fetch failure as unknown — does NOT throw", async () => {
		const cache = new UsageCache(async () => {
			throw new Error("network down");
		});

		await cache.prime();
		expect(cache.getProviderUtilization("anthropic")).toBeUndefined();
	});

	it("treats fetch returning null as unknown", async () => {
		const cache = new UsageCache(async () => null);
		await cache.prime();
		expect(cache.getProviderUtilization("anthropic")).toBeUndefined();
	});

	it("a failed refresh does not poison a previously-good cache (within TTL)", async () => {
		const now = 1_000_000_000;
		let fail = false;
		const fetcher = mock(async () => {
			if (fail) throw new Error("transient");
			return [claudeReport({ fiveHourPct: 0.4 })];
		});
		const cache = new UsageCache(fetcher, { ttlMs: 60_000, now: () => now });

		await cache.prime();
		expect(cache.getProviderUtilization("anthropic")?.worstBucketPct).toBe(0.4);

		// Force refresh, fetcher fails — previous cache survives until TTL.
		fail = true;
		await cache.refresh();

		expect(cache.getProviderUtilization("anthropic")?.worstBucketPct).toBe(0.4);
	});

	it("coalesces concurrent prime() calls into a single fetch", async () => {
		let resolveFetch: ((reports: UsageReport[]) => void) | undefined;
		const fetcher = mock(
			() =>
				new Promise<UsageReport[]>(r => {
					resolveFetch = r;
				}),
		);
		const cache = new UsageCache(fetcher);

		const a = cache.prime();
		const b = cache.prime();
		const c = cache.prime();

		// Only one fetch should have been started.
		expect(fetcher).toHaveBeenCalledTimes(1);

		resolveFetch?.([claudeReport({ fiveHourPct: 0.6 })]);
		await Promise.all([a, b, c]);

		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(cache.getProviderUtilization("anthropic")?.worstBucketPct).toBe(0.6);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Tier resolution
// ────────────────────────────────────────────────────────────────────────────

describe("UsageCache — tier resolution", () => {
	it("getProviderTier returns ok when no data is cached", () => {
		const cache = new UsageCache(async () => null);
		expect(cache.getProviderTier("anthropic")).toBe("ok");
	});

	it("returns the worst-bucket tier per the default thresholds", async () => {
		// Claude 7d-Opus thresholds: warn 0.6, advise 0.75, confirm 0.88.
		const cache = new UsageCache(async () => [claudeReport({ sevenDayOpusPct: 0.78 })]);
		await cache.prime();

		// 0.78 >= 0.75 (advise) but < 0.88 (confirm) → advise.
		expect(cache.getProviderTier("anthropic")).toBe("advise");
	});

	it("respects per-bucket overrides from routing.bucketThresholds", async () => {
		const settings = Settings.isolated();
		settings.set("routing.bucketThresholds", {
			"anthropic:5h": { warn: 0.3, advise: 0.5, confirm: 0.7 },
		});

		const cache = new UsageCache(async () => [claudeReport({ fiveHourPct: 0.55 })], { settings });
		await cache.prime();

		// Override: 0.55 >= 0.5 (advise) but < 0.7 (confirm) → advise.
		expect(cache.getProviderTier("anthropic")).toBe("advise");
	});

	it("falls back to DEFAULT_TIER_THRESHOLDS for unknown bucket IDs", () => {
		// 0.92 against default 0.75/0.85/0.95 → advise.
		const tier = tierFor(0.92, { warn: 0.75, advise: 0.85, confirm: 0.95 });
		expect(tier).toBe("advise");

		const resolved = resolveBucketThresholds("totally:made:up", undefined);
		expect(resolved.confirm).toBe(0.95);
	});

	it("worst-bucket tier wins across multiple buckets", async () => {
		// 5h at 0.92 (Claude 5h confirm 0.97 → advise) and 7d-opus at 0.6
		// (warn 0.6 → warn). Effective tier = max(advise, warn) = advise.
		const cache = new UsageCache(async () => [claudeReport({ fiveHourPct: 0.92, sevenDayOpusPct: 0.6 })]);
		await cache.prime();

		expect(cache.getProviderTier("anthropic")).toBe("advise");
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Settings TTL integration
// ────────────────────────────────────────────────────────────────────────────

describe("UsageCache — settings integration", () => {
	it("uses routing.usageCacheTtlMs from settings", async () => {
		const settings = Settings.isolated();
		settings.set("routing.usageCacheTtlMs", 5_000); // tighter TTL

		let now = 1_000_000_000;
		const fetcher = mock(async () => [claudeReport({ fiveHourPct: 0.5 })]);
		const cache = new UsageCache(fetcher, { settings, now: () => now });

		await cache.prime();
		now += 6_000; // past the configured 5s TTL
		await cache.prime();

		expect(fetcher).toHaveBeenCalledTimes(2);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Multi-provider dashboard support
// ────────────────────────────────────────────────────────────────────────────

describe("UsageCache — getAllUtilizations", () => {
	it("returns every provider with computable utilisation", async () => {
		const cache = new UsageCache(async () => [
			claudeReport({ fiveHourPct: 0.4 }),
			codexReport({ primaryPct: 0.7, secondaryPct: 0.3 }),
		]);
		await cache.prime();

		const all = cache.getAllUtilizations();
		expect(all).toHaveLength(2);
		expect(all.find(e => e.provider === "anthropic")?.utilization.worstBucketPct).toBe(0.4);
		expect(all.find(e => e.provider === "openai-codex")?.utilization.worstBucketPct).toBe(0.7);
	});

	it("returns empty when the cache is empty/expired", () => {
		const cache = new UsageCache(async () => null);
		expect(cache.getAllUtilizations()).toEqual([]);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// getReport — full-report read used by the status-line quota segment
// ────────────────────────────────────────────────────────────────────────────

describe("UsageCache — getReport", () => {
	it("returns the cached report for a known provider", async () => {
		const cache = new UsageCache(async () => [
			claudeReport({ fiveHourPct: 0.4, sevenDayPct: 0.6 }),
			codexReport({ primaryPct: 0.2 }),
		]);
		await cache.prime();

		const report = cache.getReport("anthropic");
		expect(report?.provider).toBe("anthropic");
		expect(report?.limits).toHaveLength(2);
	});

	it("returns undefined for unknown providers", async () => {
		const cache = new UsageCache(async () => [claudeReport({ fiveHourPct: 0.4 })]);
		await cache.prime();
		expect(cache.getReport("openai-codex")).toBeUndefined();
	});

	it("returns undefined when the cache is expired", async () => {
		let now = 1_000_000;
		const cache = new UsageCache(async () => [claudeReport({ fiveHourPct: 0.4 })], {
			now: () => now,
		});
		await cache.prime();
		expect(cache.getReport("anthropic")).toBeDefined();

		now += 10 * 60_000; // past the default 60s TTL
		expect(cache.getReport("anthropic")).toBeUndefined();
	});

	it("returns undefined when the cache has never been primed", () => {
		const cache = new UsageCache(async () => [claudeReport({ fiveHourPct: 0.4 })]);
		expect(cache.getReport("anthropic")).toBeUndefined();
	});
});
