/**
 * Chain walk and policy-aware skip.
 *
 * Pure logic. Given a chain of model patterns, a usage cache, an
 * optional probe cache, and a policy, decide which entry to dispatch
 * to and surface the decision so the caller can emit a `[router]`
 * notice and update `/quota`-style dashboards.
 *
 * Policy semantics:
 *
 * - `warn`     — never skip on quota; emit a notice when any chain
 *                entry is at `warn` tier or higher.
 * - `auto`     — skip any chain entry whose tier is `confirm`. Emit
 *                a notice naming what was skipped and why.
 * - `confirm`  — currently behaves as `warn`-with-attention: the notice
 *                explicitly says "would prompt at confirm tier". The
 *                ask-tool flow is not yet wired.
 * - `off`      — never skip; never emit notice. Fully bypasses routing.
 *
 * Local fallbacks (Ollama / llama.cpp / LM Studio / vLLM) get an
 * additional probe gate: if the probe cache says the local server is
 * unreachable, the entry is skipped regardless of policy. Failing loud
 * is better than failing inside the transport layer.
 *
 * Fallback semantics when every entry in the chain is throttled (auto)
 * or unreachable (any policy): pick the entry with the *lowest* tier
 * (or first reachable local) and return it as `chosen`. The notice
 * names which buckets pushed every alternative away. We never block
 * dispatch over quota.
 */

import type { Settings } from "../config/settings";
import { ROUTING_POLICIES, type RoutingPolicy } from "../config/settings-schema";
import type { ProviderUtilization, RouterTier, UsageCache } from ".";
import { extractProviderId, isLocalProvider, type LocalProbeCache, type ProbeResult } from "./probe";

const TIER_RANK: Record<RouterTier, number> = { ok: 0, warn: 1, advise: 2, confirm: 3 };

/**
 * One chain entry's evaluation context. The router builds a
 * `ChainEntryEval` per chain pattern, then picks the best per policy.
 */
export interface ChainEntryEval {
	pattern: string;
	providerId: string | undefined;
	tier: RouterTier;
	utilization: ProviderUtilization | undefined;
	probe: ProbeResult | undefined;
}

export type RoutingSkipReason =
	| "policy-skip" // tier >= confirm under auto policy
	| "probe-unreachable" // local provider failed healthcheck
	| "primary-default" // not skipped — chain head
	| "selected"; // chosen entry

/** Per-entry breakdown for /quota and notice rendering. */
export interface ChainEntryDecision extends ChainEntryEval {
	reason: RoutingSkipReason;
}

export interface RoutingDecision {
	/** Final chain pattern the resolver picked. May be any entry, including a tier=confirm entry under warn/off policy. */
	chosenPattern: string | undefined;
	/** All chain entries, in input order, annotated with why each was/was not chosen. */
	entries: ChainEntryDecision[];
	/** Effective policy for this resolution (after policyPerRole override). */
	policy: RoutingPolicy;
	/** True iff `chosenPattern` is not the chain head. */
	diverged: boolean;
	/** True iff every chain entry was throttled or unreachable; chosen is the least-bad fallback. */
	allBlocked: boolean;
	/** Human-readable note suitable for `[router] ...` chat lines. Empty when no notice should fire. */
	notice: string;
}

export interface ResolveRoutingOptions {
	/** Original chain from settings, in order. */
	chain: string[];
	/** Role being resolved (`task`, `smol`, etc.). Used to look up per-role policy override. */
	role?: string;
	settings?: Settings;
	usageCache?: UsageCache;
	probeCache?: LocalProbeCache;
}

/**
 * Resolve the chain to a `RoutingDecision`. Pure sync function — the
 * caller is responsible for priming the usage cache (via
 * `cache.prime()`) and probe cache (via `probe.ensure(providerId)` for
 * each local provider in the chain) before this is invoked.
 */
export function resolveRouting(options: ResolveRoutingOptions): RoutingDecision {
	const { chain, role, settings, usageCache, probeCache } = options;
	const policy = resolveEffectivePolicy(role, settings);

	if (chain.length === 0) {
		return {
			chosenPattern: undefined,
			entries: [],
			policy,
			diverged: false,
			allBlocked: false,
			notice: "",
		};
	}

	const evals: ChainEntryEval[] = chain.map(pattern => evaluateEntry(pattern, usageCache, probeCache));

	// Policy `off` — chain head wins, no notice.
	if (policy === "off") {
		return finalizeDecision(evals, 0, policy);
	}

	// Trivial path: every entry is ok and reachable.
	if (evals.every(e => e.tier === "ok" && e.probe?.reachable !== false)) {
		return finalizeDecision(evals, 0, policy);
	}

	// Policy `auto` — find first viable entry; fall to least-throttled if none.
	if (policy === "auto") {
		const firstViableIdx = evals.findIndex(e => isViable(e));
		if (firstViableIdx >= 0) return finalizeDecision(evals, firstViableIdx, policy);
		return finalizeDecision(evals, pickLeastBadIndex(evals), policy, /* allBlocked */ true);
	}

	// Policies `warn` and `confirm` — never skip on quota alone, but DO
	// step past unreachable local entries (probe is structural, not
	// quota; an unreachable server simply can't serve the request).
	const headIdx = pickFirstReachable(evals);
	if (headIdx === -1) {
		// Every entry is an unreachable local provider — fall back to chain head.
		// Better than blocking; user sees the notice and knows.
		return finalizeDecision(evals, 0, policy, /* allBlocked */ true);
	}
	return finalizeDecision(evals, headIdx, policy);
}

function evaluateEntry(
	pattern: string,
	usageCache: UsageCache | undefined,
	probeCache: LocalProbeCache | undefined,
): ChainEntryEval {
	const providerId = extractProviderId(pattern);
	const utilization = providerId && usageCache ? usageCache.getProviderUtilization(providerId) : undefined;
	const tier = providerId && usageCache ? usageCache.getProviderTier(providerId) : "ok";
	const probe = providerId && probeCache && isLocalProvider(providerId) ? probeCache.get(providerId) : undefined;

	return { pattern, providerId, tier, utilization, probe };
}

function isViable(entry: ChainEntryEval): boolean {
	if (entry.probe && !entry.probe.reachable) return false;
	if (TIER_RANK[entry.tier] >= TIER_RANK.confirm) return false;
	return true;
}

function pickFirstReachable(evals: ChainEntryEval[]): number {
	for (let i = 0; i < evals.length; i++) {
		const entry = evals[i];
		if (!entry) continue;
		if (entry.probe && !entry.probe.reachable) continue;
		return i;
	}
	return -1;
}

/**
 * Pick the entry with the lowest tier rank. Ties broken by chain
 * order (earlier entries win). Used when every entry has crossed the
 * `confirm` threshold under `auto` policy.
 */
function pickLeastBadIndex(evals: ChainEntryEval[]): number {
	let bestIdx = 0;
	let bestRank = Number.POSITIVE_INFINITY;
	for (let i = 0; i < evals.length; i++) {
		const entry = evals[i];
		if (!entry) continue;
		// Penalise unreachable locals more than any tier; an unreachable
		// server can't serve, period.
		const rank = entry.probe && !entry.probe.reachable ? Number.MAX_SAFE_INTEGER : TIER_RANK[entry.tier];
		if (rank < bestRank) {
			bestRank = rank;
			bestIdx = i;
		}
	}
	return bestIdx;
}

function finalizeDecision(
	evals: ChainEntryEval[],
	chosenIdx: number,
	policy: RoutingPolicy,
	allBlocked = false,
): RoutingDecision {
	const entries: ChainEntryDecision[] = evals.map((entry, idx) => ({
		...entry,
		reason: reasonFor(entry, idx, chosenIdx, policy),
	}));
	const chosen = entries[chosenIdx];
	const chosenPattern = chosen?.pattern;
	const diverged = chosenIdx > 0;
	const notice = buildNotice(entries, chosen, policy, diverged, allBlocked);

	return {
		chosenPattern,
		entries,
		policy,
		diverged,
		allBlocked,
		notice,
	};
}

function reasonFor(entry: ChainEntryEval, idx: number, chosenIdx: number, policy: RoutingPolicy): RoutingSkipReason {
	if (idx === chosenIdx) return "selected";
	if (entry.probe && !entry.probe.reachable) return "probe-unreachable";
	if (policy === "auto" && TIER_RANK[entry.tier] >= TIER_RANK.confirm) return "policy-skip";
	return "primary-default";
}

function buildNotice(
	entries: ChainEntryDecision[],
	chosen: ChainEntryDecision | undefined,
	policy: RoutingPolicy,
	diverged: boolean,
	allBlocked: boolean,
): string {
	if (policy === "off" || !chosen) return "";

	const parts: string[] = [];
	const chosenLabel = chosen.pattern;

	if (diverged) {
		const skipped = entries
			.slice(0, entries.indexOf(chosen))
			.map(e => describeSkip(e))
			.filter(Boolean);
		const skippedSummary = skipped.length > 0 ? ` (skipped: ${skipped.join(", ")})` : "";
		parts.push(`routed to ${chosenLabel}${skippedSummary}`);
	} else if (chosen.tier !== "ok") {
		// Same primary, but it has crossed a tier — still useful to surface.
		const util = chosen.utilization;
		const pct = util ? Math.round(util.worstBucketPct * 100) : undefined;
		const bucket = util?.worstBucketLabel;
		if (pct !== undefined && bucket) {
			const tierLabel = chosen.tier;
			parts.push(`${chosenLabel}: ${bucket} at ${pct}% (${tierLabel})`);
		}
	}

	if (allBlocked) parts.push("all entries throttled or unreachable — using least-bad fallback");

	if (policy === "confirm" && chosen.tier === "confirm") {
		// Interactive confirmation is not yet wired.
		parts.push("would prompt under confirm policy (interactive ask wiring lands in B5 phase 3b)");
	}

	return parts.length === 0 ? "" : `[router] ${parts.join("; ")}`;
}

function describeSkip(entry: ChainEntryDecision): string {
	const provider = entry.providerId ?? entry.pattern;
	if (entry.reason === "probe-unreachable") return `${provider} unreachable`;
	if (entry.reason === "policy-skip") {
		const util = entry.utilization;
		const pct = util ? Math.round(util.worstBucketPct * 100) : undefined;
		const bucket = util?.worstBucketLabel;
		if (pct !== undefined && bucket) return `${provider} ${bucket} ${pct}%`;
		return `${provider} ${entry.tier}`;
	}
	return "";
}

function resolveEffectivePolicy(role: string | undefined, settings: Settings | undefined): RoutingPolicy {
	if (!settings) return "warn";

	if (role) {
		const perRole = settings.get("routing.policyPerRole") as Record<string, RoutingPolicy> | undefined;
		const override = perRole?.[role];
		if (override && (ROUTING_POLICIES as readonly string[]).includes(override)) {
			return override;
		}
	}

	const global = settings.get("routing.policy") as RoutingPolicy | undefined;
	return global ?? "warn";
}
