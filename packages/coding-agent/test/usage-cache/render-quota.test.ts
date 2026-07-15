/**
 * Phase 4 contract tests for the `/quota` dashboard renderer.
 *
 * Pure markdown output. Asserts the structural elements callers and
 * the user rely on, not the exact prose:
 * - Provider lines name the worst bucket and percentage.
 * - Role table includes chain entries, current policy, and effective tier.
 * - Glyph escalation reflects tier severity.
 * - Empty inputs degrade gracefully (no crashes, helpful copy).
 */

import { describe, expect, it } from "bun:test";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type RouterTier, renderQuotaDashboard, type UsageCache } from "@oh-my-pi/pi-coding-agent/usage-cache";

function mockUsageCache(perProvider: Record<string, RouterTier>): UsageCache {
	return {
		getProviderTier: (id: string) => perProvider[id] ?? "ok",
		getProviderUtilization: () => undefined,
		getAllUtilizations: () => [],
		prime: async () => null,
		refresh: async () => null,
		lastFetchedAt: undefined,
		isFresh: false,
	} as unknown as UsageCache;
}

function claudeReport(opts: { fiveHourPct?: number; sevenDayOpusPct?: number; resetsAt?: number }): UsageReport {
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
	if (opts.sevenDayOpusPct !== undefined) {
		limits.push({
			id: "anthropic:7d:opus",
			label: "Claude 7 Day (Opus)",
			scope: { provider: "anthropic" as const, windowId: "7d", tier: "Opus" },
			window: { id: "7d", label: "7 Day", resetsAt: opts.resetsAt },
			amount: { unit: "percent" as const, usedFraction: opts.sevenDayOpusPct },
		});
	}
	return { provider: "anthropic", fetchedAt: Date.now(), limits };
}

describe("renderQuotaDashboard — provider section", () => {
	it("emits a provider line per report with the worst bucket", () => {
		const settings = Settings.isolated();
		const md = renderQuotaDashboard({
			reports: [claudeReport({ fiveHourPct: 0.45, sevenDayOpusPct: 0.92, resetsAt: Date.now() + 3_600_000 })],
			settings,
		});

		expect(md).toContain("**anthropic**");
		expect(md).toContain("Claude 7 Day (Opus)");
		expect(md).toContain("92%");
	});

	it("annotates worst bucket with tier glyph", () => {
		const settings = Settings.isolated();
		const md = renderQuotaDashboard({
			reports: [claudeReport({ fiveHourPct: 0.96 })],
			settings,
		});

		// 96% maps to confirm tier in the approximator.
		expect(md).toContain("[confirm");
		expect(md).toMatch(/⚠/);
	});

	it("includes a reset countdown when resetsAt is known", () => {
		const settings = Settings.isolated();
		const inOneHour = Date.now() + 3_600_000 + 60_000; // 1h 1m from now
		const md = renderQuotaDashboard({
			reports: [claudeReport({ fiveHourPct: 0.45, resetsAt: inOneHour })],
			settings,
			now: Date.now(),
		});
		expect(md).toMatch(/resets 1h \d+m|resets 1h/);
	});

	it("ok tier emits no glyph", () => {
		const settings = Settings.isolated();
		const md = renderQuotaDashboard({
			reports: [claudeReport({ fiveHourPct: 0.3 })],
			settings,
		});
		expect(md).toContain("[ok]");
		// No warning glyphs for ok.
		const okLineMatch = md.match(/\*\*anthropic\*\*[^\n]+/);
		expect(okLineMatch?.[0]).not.toMatch(/⚠/);
	});

	it("empty reports → friendly fallback, not crash", () => {
		const settings = Settings.isolated();
		const md = renderQuotaDashboard({ reports: [], settings });
		expect(md).toContain("No usage data");
	});
});

describe("renderQuotaDashboard — role table", () => {
	it("lists every configured role with its chain, policy, and effective tier", () => {
		const settings = Settings.isolated();
		settings.setModelRoleChain("task", ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"]);
		settings.setModelRole("default", "anthropic/claude-opus-4-7");

		const md = renderQuotaDashboard({
			reports: [],
			settings,
			usageCache: mockUsageCache({ "openai-codex": "ok" }),
		});

		expect(md).toContain("| `task` |");
		expect(md).toContain("openai-codex/gpt-5.2-codex");
		expect(md).toContain("github-copilot/claude-sonnet-4-5");
		expect(md).toContain("→"); // chain separator
		expect(md).toContain("| `default` |");
	});

	it("policy column reflects routing.policyPerRole override", () => {
		const settings = Settings.isolated();
		settings.setModelRoleChain("task", ["a/x"]);
		settings.set("routing.policy", "warn");
		settings.set("routing.policyPerRole", { task: "auto" });

		const md = renderQuotaDashboard({ reports: [], settings });
		expect(md).toContain("auto (override)");
	});

	it("effective column glyphs the worst tier when present", () => {
		const settings = Settings.isolated();
		settings.setModelRoleChain("task", ["openai-codex/gpt-5.2-codex"]);

		const md = renderQuotaDashboard({
			reports: [],
			settings,
			usageCache: mockUsageCache({ "openai-codex": "advise" }),
		});

		expect(md).toMatch(/advise/);
	});

	it("no roles configured → friendly fallback", () => {
		const settings = Settings.isolated();
		const md = renderQuotaDashboard({ reports: [], settings });
		expect(md).toContain("No `modelRoles` configured");
	});

	it("global policy footer reflects current routing.policy", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");
		const md = renderQuotaDashboard({ reports: [], settings });
		expect(md).toContain("Global policy: `auto`");
	});
});
