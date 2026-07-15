/**
 * Phase 3a contract tests for `resolveRouting`.
 *
 * Walks every policy × tier × probe-state combination the B5 plan
 * promises, plus the per-role override path and the failure-mode
 * fall-back semantics. Mocks UsageCache and LocalProbeCache as duck-
 * typed objects so the routing logic is the unit under test.
 */

import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type LocalProbeCache,
	type ProbeResult,
	type ProviderUtilization,
	type RouterTier,
	resolveRouting,
	type UsageCache,
} from "@oh-my-pi/pi-coding-agent/usage-cache";

// ────────────────────────────────────────────────────────────────────────────
// Test doubles
// ────────────────────────────────────────────────────────────────────────────

function mockUsageCache(
	perProvider: Record<string, { tier: RouterTier; util?: Partial<ProviderUtilization> }>,
): UsageCache {
	return {
		getProviderTier: (id: string) => perProvider[id]?.tier ?? "ok",
		getProviderUtilization: (id: string): ProviderUtilization | undefined => {
			const entry = perProvider[id];
			if (!entry?.util) return undefined;
			return {
				worstBucketPct: entry.util.worstBucketPct ?? 0.5,
				worstBucketId: entry.util.worstBucketId ?? `${id}:bucket`,
				worstBucketLabel: entry.util.worstBucketLabel ?? "Bucket",
				resetsAt: entry.util.resetsAt,
				fetchedAt: entry.util.fetchedAt ?? Date.now(),
			};
		},
		// Methods the routing module doesn't call — stubs.
		getAllUtilizations: () => [],
		prime: async () => null,
		refresh: async () => null,
		lastFetchedAt: undefined,
		isFresh: false,
	} as unknown as UsageCache;
}

function mockProbeCache(perProvider: Record<string, boolean>): LocalProbeCache {
	return {
		get: (id: string): ProbeResult | undefined => {
			if (!(id in perProvider)) return undefined;
			const reachable = perProvider[id]!;
			return {
				reachable,
				source: reachable ? "ok" : "unreachable",
				checkedAt: Date.now(),
			};
		},
		ensure: async () => ({ reachable: true, source: "ok", checkedAt: Date.now() }),
	} as unknown as LocalProbeCache;
}

// ────────────────────────────────────────────────────────────────────────────
// policy: off
// ────────────────────────────────────────────────────────────────────────────

describe("resolveRouting — policy: off", () => {
	it("returns the chain head regardless of tier", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "off");

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"],
			settings,
			usageCache: mockUsageCache({ "openai-codex": { tier: "confirm" } }),
		});

		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
		expect(decision.diverged).toBe(false);
		expect(decision.notice).toBe("");
	});

	it("returns the chain head even when probe says unreachable", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "off");

		const decision = resolveRouting({
			chain: ["ollama/qwen3.6:27b", "github-copilot/claude-sonnet-4-5"],
			settings,
			probeCache: mockProbeCache({ ollama: false }),
		});

		expect(decision.chosenPattern).toBe("ollama/qwen3.6:27b");
		expect(decision.notice).toBe("");
	});
});

// ────────────────────────────────────────────────────────────────────────────
// policy: warn (default)
// ────────────────────────────────────────────────────────────────────────────

describe("resolveRouting — policy: warn", () => {
	it("returns chain head with empty notice when all entries are ok", () => {
		const settings = Settings.isolated(); // warn is the default
		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex"],
			settings,
		});
		expect(decision.policy).toBe("warn");
		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
		expect(decision.diverged).toBe(false);
		expect(decision.notice).toBe("");
	});

	it("does NOT skip on quota — head wins even at confirm tier", () => {
		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"],
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "confirm",
					util: { worstBucketPct: 0.96, worstBucketLabel: "5h Window" },
				},
			}),
		});

		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
		expect(decision.diverged).toBe(false);
	});

	it("emits a notice when the chosen entry has crossed a tier", () => {
		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex"],
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "confirm",
					util: { worstBucketPct: 0.96, worstBucketLabel: "5h Window" },
				},
			}),
		});

		expect(decision.notice).toContain("[router]");
		expect(decision.notice).toContain("96%");
		expect(decision.notice).toContain("5h Window");
	});

	it("steps past unreachable local entries even though it doesn't skip on quota", () => {
		const decision = resolveRouting({
			chain: ["ollama/qwen3.6:27b", "github-copilot/claude-sonnet-4-5"],
			probeCache: mockProbeCache({ ollama: false }),
		});

		expect(decision.chosenPattern).toBe("github-copilot/claude-sonnet-4-5");
		expect(decision.diverged).toBe(true);
		expect(decision.entries[0]?.reason).toBe("probe-unreachable");
		expect(decision.notice).toContain("routed to github-copilot/claude-sonnet-4-5");
		expect(decision.notice).toContain("ollama unreachable");
	});

	it("when every local entry is unreachable, falls back to chain head with allBlocked", () => {
		const decision = resolveRouting({
			chain: ["ollama/qwen3.6:27b", "lm-studio/some-model"],
			probeCache: mockProbeCache({ ollama: false, "lm-studio": false }),
		});

		expect(decision.chosenPattern).toBe("ollama/qwen3.6:27b");
		expect(decision.allBlocked).toBe(true);
		expect(decision.notice).toContain("all entries throttled or unreachable");
	});
});

// ────────────────────────────────────────────────────────────────────────────
// policy: auto
// ────────────────────────────────────────────────────────────────────────────

describe("resolveRouting — policy: auto", () => {
	it("skips chain entries at confirm tier; picks the first viable", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5", "ollama/qwen3.6:27b"],
			settings,
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "confirm",
					util: { worstBucketPct: 0.96, worstBucketLabel: "5h Window" },
				},
				"github-copilot": { tier: "ok" },
			}),
		});

		expect(decision.chosenPattern).toBe("github-copilot/claude-sonnet-4-5");
		expect(decision.diverged).toBe(true);
		expect(decision.entries[0]?.reason).toBe("policy-skip");
		expect(decision.entries[1]?.reason).toBe("selected");
		expect(decision.notice).toContain("routed to github-copilot/claude-sonnet-4-5");
		expect(decision.notice).toContain("openai-codex");
	});

	it("at warn/advise tier the entry is still viable under auto", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"],
			settings,
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "advise",
					util: { worstBucketPct: 0.87, worstBucketLabel: "5h Window" },
				},
			}),
		});

		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
		expect(decision.diverged).toBe(false);
	});

	it("falls to least-throttled when every entry is at confirm tier", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"],
			settings,
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "confirm",
					util: { worstBucketPct: 0.99, worstBucketLabel: "5h" },
				},
				"github-copilot": {
					tier: "confirm",
					util: { worstBucketPct: 0.96, worstBucketLabel: "premium" },
				},
			}),
		});

		// Both are at confirm tier rank 3; order preserves chain order on ties.
		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
		expect(decision.allBlocked).toBe(true);
		expect(decision.notice).toContain("all entries throttled");
	});

	it("skips probe-unreachable local even under auto", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");

		const decision = resolveRouting({
			chain: ["ollama/qwen3.6:27b", "github-copilot/claude-sonnet-4-5"],
			settings,
			probeCache: mockProbeCache({ ollama: false }),
		});

		expect(decision.chosenPattern).toBe("github-copilot/claude-sonnet-4-5");
		expect(decision.entries[0]?.reason).toBe("probe-unreachable");
	});

	it("when ALL entries are unreachable local, allBlocked true and least-bad pick", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");

		const decision = resolveRouting({
			chain: ["ollama/qwen3.6:27b", "lm-studio/x"],
			settings,
			probeCache: mockProbeCache({ ollama: false, "lm-studio": false }),
		});

		expect(decision.chosenPattern).toBeDefined();
		expect(decision.allBlocked).toBe(true);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// policy: confirm (Phase 3a placeholder semantics)
// ────────────────────────────────────────────────────────────────────────────

describe("resolveRouting — policy: confirm (3a placeholder)", () => {
	it("behaves like warn — does not skip on quota", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "confirm");

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"],
			settings,
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "confirm",
					util: { worstBucketPct: 0.96, worstBucketLabel: "5h" },
				},
			}),
		});

		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
		expect(decision.diverged).toBe(false);
	});

	it("notice mentions Phase 3b ask-tool wiring when chosen tier === confirm", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "confirm");

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex"],
			settings,
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "confirm",
					util: { worstBucketPct: 0.96, worstBucketLabel: "5h" },
				},
			}),
		});

		expect(decision.notice).toContain("would prompt under confirm policy");
	});

	it("notice does NOT mention confirm prompt when chosen tier < confirm", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "confirm");

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex"],
			settings,
			usageCache: mockUsageCache({
				"openai-codex": {
					tier: "warn",
					util: { worstBucketPct: 0.81, worstBucketLabel: "5h" },
				},
			}),
		});

		expect(decision.notice).not.toContain("would prompt under confirm");
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Per-role policy override
// ────────────────────────────────────────────────────────────────────────────

describe("resolveRouting — per-role policy override", () => {
	it("policyPerRole[role] beats global policy", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "warn");
		settings.set("routing.policyPerRole", { task: "auto" });

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"],
			role: "task",
			settings,
			usageCache: mockUsageCache({
				"openai-codex": { tier: "confirm", util: { worstBucketPct: 0.96 } },
			}),
		});

		// auto skips the confirm-tier head.
		expect(decision.policy).toBe("auto");
		expect(decision.chosenPattern).toBe("github-copilot/claude-sonnet-4-5");
	});

	it("unknown role falls through to global policy", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "warn");
		settings.set("routing.policyPerRole", { task: "auto" });

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5"],
			role: "smol", // not in policyPerRole
			settings,
			usageCache: mockUsageCache({
				"openai-codex": { tier: "confirm", util: { worstBucketPct: 0.96 } },
			}),
		});

		expect(decision.policy).toBe("warn");
		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
	});

	it("invalid policy value falls through to global", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "warn");
		settings.set("routing.policyPerRole", { task: "garbage-value" } as unknown as Record<string, "warn">);

		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex"],
			role: "task",
			settings,
			usageCache: mockUsageCache({ "openai-codex": { tier: "ok" } }),
		});

		expect(decision.policy).toBe("warn");
	});

	it("no settings at all defaults to warn policy", () => {
		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex"],
		});
		expect(decision.policy).toBe("warn");
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Edge cases
// ────────────────────────────────────────────────────────────────────────────

describe("resolveRouting — edge cases", () => {
	it("empty chain returns undefined chosen pattern and no notice", () => {
		const decision = resolveRouting({ chain: [] });
		expect(decision.chosenPattern).toBeUndefined();
		expect(decision.entries).toEqual([]);
		expect(decision.notice).toBe("");
	});

	it("no usageCache provided → all entries treated as ok", () => {
		const decision = resolveRouting({
			chain: ["openai-codex/gpt-5.2-codex"],
		});
		expect(decision.chosenPattern).toBe("openai-codex/gpt-5.2-codex");
		expect(decision.entries[0]?.tier).toBe("ok");
	});

	it("no probeCache provided → all entries treated as reachable", () => {
		const decision = resolveRouting({
			chain: ["ollama/qwen3.6:27b"],
		});
		expect(decision.chosenPattern).toBe("ollama/qwen3.6:27b");
		expect(decision.entries[0]?.probe).toBeUndefined();
	});

	it("cloud provider probe is ignored even if probeCache has an entry", () => {
		// Defensive: anthropic isn't a local provider so probe gate should
		// not apply even if someone managed to put it in the probe cache.
		const decision = resolveRouting({
			chain: ["anthropic/claude-opus-4-7"],
			probeCache: mockProbeCache({ anthropic: false }),
		});
		expect(decision.chosenPattern).toBe("anthropic/claude-opus-4-7");
		expect(decision.entries[0]?.probe).toBeUndefined();
	});

	it("entries[].reason classifies correctly across a mixed chain", () => {
		const settings = Settings.isolated();
		settings.set("routing.policy", "auto");

		const decision = resolveRouting({
			chain: [
				"openai-codex/gpt-5.2-codex", // skipped: confirm tier
				"ollama/qwen3.6:27b", // skipped: probe unreachable
				"github-copilot/claude-sonnet-4-5", // selected
			],
			settings,
			usageCache: mockUsageCache({
				"openai-codex": { tier: "confirm", util: { worstBucketPct: 0.96 } },
				"github-copilot": { tier: "ok" },
			}),
			probeCache: mockProbeCache({ ollama: false }),
		});

		expect(decision.entries[0]?.reason).toBe("policy-skip");
		expect(decision.entries[1]?.reason).toBe("probe-unreachable");
		expect(decision.entries[2]?.reason).toBe("selected");
		expect(decision.chosenPattern).toBe("github-copilot/claude-sonnet-4-5");
	});

	it("chain order is preserved in entries[]", () => {
		const decision = resolveRouting({
			chain: ["a/x", "b/y", "c/z"],
		});
		expect(decision.entries.map(e => e.pattern)).toEqual(["a/x", "b/y", "c/z"]);
	});
});
