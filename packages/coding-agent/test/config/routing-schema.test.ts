/**
 * Phase 1 contract tests for B5 usage-aware routing settings:
 *
 * - `modelRoles[role]` accepts both a single string and a fallback chain
 *   (`string[]`).
 * - `getModelRole` returns a comma-joined view of chain values so that
 *   pre-B5 callers using `normalizeModelPatternList` semantics get the
 *   same result they got from a comma-separated single string.
 * - `getModelRoleChain` always returns the array form (or `undefined`).
 * - `setModelRoleChain` collapses single-element chains to plain strings
 *   for clean YAML output but preserves multi-element arrays.
 * - `routing.*` schema entries have the documented defaults from the
 *   B5 plan.
 */

import { describe, expect, it } from "bun:test";
import {
	DEFAULT_BUCKET_THRESHOLDS,
	DEFAULT_CONFIRM_TIMEOUT_MS,
	DEFAULT_TIER_THRESHOLDS,
	DEFAULT_USAGE_CACHE_TTL_MS,
	ROUTING_POLICIES,
	Settings,
} from "@oh-my-pi/pi-coding-agent/config/settings";

describe("modelRoles chain helpers", () => {
	it("setModelRole + getModelRole round-trips a single string", () => {
		const settings = Settings.isolated();
		settings.setModelRole("task", "openai-codex/gpt-5.2-codex");

		expect(settings.getModelRole("task")).toBe("openai-codex/gpt-5.2-codex");
		expect(settings.getModelRoleChain("task")).toEqual(["openai-codex/gpt-5.2-codex"]);
	});

	it("setModelRoleChain stores multi-entry chain as array", () => {
		const settings = Settings.isolated();
		const chain = ["openai-codex/gpt-5.2-codex", "github-copilot/claude-sonnet-4-5", "ollama/qwen3.6:27b"];
		settings.setModelRoleChain("task", chain);

		expect(settings.getModelRoleChain("task")).toEqual(chain);
		// Raw record preserves the array shape — important for YAML clean-up.
		expect(settings.getModelRoles().task).toEqual(chain);
	});

	it("setModelRoleChain collapses single-element chains to a plain string", () => {
		const settings = Settings.isolated();
		settings.setModelRoleChain("smol", ["github-copilot/gpt-4o-mini"]);

		// Stored as plain string for clean YAML.
		expect(settings.getModelRoles().smol).toBe("github-copilot/gpt-4o-mini");
		// But chain accessor still returns the array form.
		expect(settings.getModelRoleChain("smol")).toEqual(["github-copilot/gpt-4o-mini"]);
		// And the legacy single-string accessor agrees.
		expect(settings.getModelRole("smol")).toBe("github-copilot/gpt-4o-mini");
	});

	it("getModelRole returns comma-joined view of a chain", () => {
		// Pre-B5 consumers use `normalizeModelPatternList` which splits on
		// commas. Joining with commas preserves their semantics.
		const settings = Settings.isolated();
		settings.setModelRoleChain("task", ["a", "b", "c"]);

		expect(settings.getModelRole("task")).toBe("a,b,c");
	});

	it("getModelRoleChain splits a comma-separated single string", () => {
		// Backwards compat: someone stored the chain as a comma-separated
		// string before B5 lands.
		const settings = Settings.isolated();
		settings.setModelRole("task", "a , b ,c");

		expect(settings.getModelRoleChain("task")).toEqual(["a", "b", "c"]);
	});

	it("setModelRoleChain trims whitespace and drops empties", () => {
		const settings = Settings.isolated();
		settings.setModelRoleChain("task", [" a ", "", "  ", "b"]);

		expect(settings.getModelRoleChain("task")).toEqual(["a", "b"]);
	});

	it("returns undefined for unset roles", () => {
		const settings = Settings.isolated();

		expect(settings.getModelRole("nonexistent")).toBeUndefined();
		expect(settings.getModelRoleChain("nonexistent")).toBeUndefined();
	});

	it("getModelRoleChain returns undefined for a role set to whitespace", () => {
		const settings = Settings.isolated();
		settings.setModelRole("task", "   ");

		// All-whitespace string normalises to no usable entries.
		expect(settings.getModelRoleChain("task")).toBeUndefined();
	});

	it("overrideModelRoles preserves chain values", () => {
		const settings = Settings.isolated();
		settings.setModelRoleChain("task", ["a", "b"]);
		settings.setModelRole("smol", "haiku");

		settings.overrideModelRoles({ task: ["x", "y"], slow: "sonnet" });

		expect(settings.getModelRoleChain("task")).toEqual(["x", "y"]);
		expect(settings.getModelRole("smol")).toBe("haiku"); // preserved
		expect(settings.getModelRole("slow")).toBe("sonnet");
	});

	it("overrideModelRoles skips empty/null/undefined entries", () => {
		const settings = Settings.isolated();
		settings.setModelRole("task", "primary");

		settings.overrideModelRoles({
			task: "", // dropped
			smol: [], // dropped
			plan: "fresh",
		});

		expect(settings.getModelRole("task")).toBe("primary");
		expect(settings.getModelRole("smol")).toBeUndefined();
		expect(settings.getModelRole("plan")).toBe("fresh");
	});

	it("setModelRoleChain writes the global layer in global storage mode", () => {
		const settings = Settings.isolated(); // modelRoleStorage defaults to "global"
		settings.setModelRoleChain("task", ["a", "b"]);

		expect(settings.getModelRoleProvenance("task")).toBe("global");
		expect(settings.getGlobalModelRole("task")).toBe("a,b");
		expect(settings.getModelRoleChain("task")).toEqual(["a", "b"]);
	});

	it("setModelRoleChain writes the project layer in project storage mode", () => {
		const settings = Settings.isolated();
		settings.override("modelRoleStorage", "project");

		settings.setModelRoleChain("task", ["a", "b"]);

		// Chain lands in the project layer, not the global one.
		expect(settings.getModelRoleProvenance("task")).toBe("project");
		expect(settings.getGlobalModelRole("task")).toBeUndefined();
		expect(settings.getProjectModelRole("task")).toBe("a,b");
		expect(settings.getModelRoleChain("task")).toEqual(["a", "b"]);
	});

	it("setModelRoleChain with an empty chain clears the role in project mode", () => {
		const settings = Settings.isolated();
		settings.override("modelRoleStorage", "project");
		settings.setModelRoleChain("task", ["a", "b"]);
		expect(settings.getModelRoleChain("task")).toEqual(["a", "b"]);

		settings.setModelRoleChain("task", []);
		expect(settings.getModelRoleChain("task")).toBeUndefined();
		expect(settings.getModelRole("task")).toBeUndefined();
	});
});

describe("routing.* schema defaults", () => {
	it("routing.policy defaults to warn", () => {
		const settings = Settings.isolated();
		expect(settings.get("routing.policy")).toBe("warn");
	});

	it("routing.policy values match the exported enum", () => {
		expect(ROUTING_POLICIES).toEqual(["warn", "confirm", "auto", "off"]);
	});

	it("routing.tierThresholds defaults match DEFAULT_TIER_THRESHOLDS", () => {
		const settings = Settings.isolated();
		expect(settings.get("routing.tierThresholds.warn")).toBe(DEFAULT_TIER_THRESHOLDS.warn);
		expect(settings.get("routing.tierThresholds.advise")).toBe(DEFAULT_TIER_THRESHOLDS.advise);
		expect(settings.get("routing.tierThresholds.confirm")).toBe(DEFAULT_TIER_THRESHOLDS.confirm);
	});

	it("routing.confirmTimeoutMs default is 30s per plan", () => {
		const settings = Settings.isolated();
		expect(settings.get("routing.confirmTimeoutMs")).toBe(DEFAULT_CONFIRM_TIMEOUT_MS);
		expect(DEFAULT_CONFIRM_TIMEOUT_MS).toBe(30_000);
	});

	it("routing.usageCacheTtlMs default is 60s per plan", () => {
		const settings = Settings.isolated();
		expect(settings.get("routing.usageCacheTtlMs")).toBe(DEFAULT_USAGE_CACHE_TTL_MS);
		expect(DEFAULT_USAGE_CACHE_TTL_MS).toBe(60_000);
	});

	it("routing.bucketThresholds default is empty (per-bucket overrides only)", () => {
		// The defaults are exposed as DEFAULT_BUCKET_THRESHOLDS for the
		// resolver to fall back to. Settings stores user overrides only.
		const settings = Settings.isolated();
		expect(settings.get("routing.bucketThresholds")).toEqual({});
	});

	it("DEFAULT_BUCKET_THRESHOLDS covers the load-bearing buckets from the plan", () => {
		// Per-plan tuning: load-bearing weekly buckets are stricter than
		// fast-resetting hourly buckets, since burning a week's quota is
		// harder to recover from than burning a 5h window. Bucket keys
		// match the `limit.id` values emitted by packages/ai/src/usage/*.ts.

		// Claude 7d-Opus stricter than Claude 5h.
		expect(DEFAULT_BUCKET_THRESHOLDS["anthropic:7d:opus"]?.confirm).toBe(0.88);
		expect(DEFAULT_BUCKET_THRESHOLDS["anthropic:5h"]?.confirm).toBe(0.97);

		// Codex secondary (weekly) stricter than primary (5h).
		expect(DEFAULT_BUCKET_THRESHOLDS["openai-codex:secondary"]?.confirm).toBe(0.9);
		expect(DEFAULT_BUCKET_THRESHOLDS["openai-codex:primary"]?.confirm).toBe(0.97);

		// Copilot premium gets a row.
		expect(DEFAULT_BUCKET_THRESHOLDS["copilot:premium_interactions"]?.warn).toBe(0.7);
	});

	it("routing.policyPerRole default is empty record", () => {
		const settings = Settings.isolated();
		expect(settings.get("routing.policyPerRole")).toEqual({});
	});
});
