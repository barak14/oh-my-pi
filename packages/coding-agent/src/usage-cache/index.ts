/**
 * B5 usage cache — TTL-cached provider utilisation lookup.
 *
 * Wraps an injected `fetchUsageReports` function (typically backed by
 * `AgentSession.fetchUsageReports()` which calls each provider's
 * `packages/ai/src/usage/*.ts` fetcher). The wrapper:
 *
 * - Caches the merged report list for `ttlMs` (default 60s from
 *   `routing.usageCacheTtlMs`) so the dispatch hot path stays fast.
 * - Coalesces concurrent in-flight refreshes into a single fetch.
 * - Treats fetch failures as "unknown utilisation": `undefined` from
 *   {@link UsageCache.getProviderUtilization}. The resolver MUST NOT
 *   penalise a provider on `undefined` — surprise unavailability is
 *   worse than burning quota (R3 in the B5 plan).
 *
 * Design rules:
 *
 * - {@link UsageCache.getProviderUtilization} is **synchronous** against
 *   the cache. Callers (the resolver) consult it inline; the periodic
 *   refresh runs in the background via {@link UsageCache.prime}.
 * - {@link UsageCache.getProviderTier} consumes the per-bucket threshold
 *   table from {@link DEFAULT_BUCKET_THRESHOLDS} plus user overrides
 *   from `routing.bucketThresholds`. Tier per provider = highest tier
 *   any bucket has crossed.
 * - The cache holds the most recent **successful** fetch. A failed
 *   refresh does not poison the cache; the previous report continues
 *   to serve until its TTL expires, after which utilisation becomes
 *   `undefined` (signalling "stale, treat as unknown").
 */

import type { OAuthAccountIdentity, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import type { Settings } from "../config/settings";
import {
	DEFAULT_BUCKET_THRESHOLDS,
	DEFAULT_TIER_THRESHOLDS,
	DEFAULT_USAGE_CACHE_TTL_MS,
	type RouterTierThresholds,
} from "../config/settings-schema";
import { reportMatchesActiveAccount } from "../slash-commands/helpers/active-oauth-account";

/**
 * Tier the resolver should treat the provider as being in. Computed
 * from the worst (highest-utilisation) bucket's percentage compared
 * to the per-bucket threshold table.
 */
export type RouterTier = "ok" | "warn" | "advise" | "confirm";

/**
 * Snapshot of a provider's utilisation as of the last successful
 * fetch. `undefined` from {@link UsageCache.getProviderUtilization}
 * means "no data" — fetch failed, fetcher unavailable, or cache empty.
 * Callers MUST treat unknown as non-throttled.
 */
export interface ProviderUtilization {
	/** 0..1 fraction of the worst bucket's utilisation. */
	worstBucketPct: number;
	/** Fetcher-emitted limit ID of the worst bucket (e.g. `anthropic:7d:opus`). */
	worstBucketId: string;
	/** Human label of the worst bucket (e.g. "Claude 7 Day (Opus)"). */
	worstBucketLabel: string;
	/** Reset timestamp (ms epoch) of the worst bucket's window, when known. */
	resetsAt: number | undefined;
	/** When this snapshot was fetched (ms epoch). */
	fetchedAt: number;
}

export type FetchUsageReports = () => Promise<UsageReport[] | null>;

export interface UsageCacheOptions {
	settings?: Settings;
	/** Override TTL. Defaults to `routing.usageCacheTtlMs`. */
	ttlMs?: number;
	/** For testing — override Date.now(). */
	now?: () => number;
}

/**
 * Compute the worst-bucket utilisation across a single report's limits.
 * Returns `undefined` when no limit has computable utilisation.
 *
 * Computable utilisation means we can derive a 0..1 fraction:
 * - `usedFraction` is the canonical signal from the fetchers.
 * - If absent, we fall back to `used / limit` when both are defined.
 * - If neither is computable, the bucket is skipped — unknown
 *   utilisation never penalises the provider.
 */
function computeWorstBucket(report: UsageReport): ProviderUtilization | undefined {
	let worst: { pct: number; limit: UsageLimit } | undefined;

	for (const limit of report.limits) {
		const pct = computeBucketPct(limit);
		if (pct === undefined) continue;
		if (!worst || pct > worst.pct) {
			worst = { pct, limit };
		}
	}

	if (!worst) return undefined;

	return {
		worstBucketPct: worst.pct,
		worstBucketId: worst.limit.id,
		worstBucketLabel: worst.limit.label,
		resetsAt: worst.limit.window?.resetsAt,
		fetchedAt: report.fetchedAt,
	};
}

export function computeBucketPct(limit: UsageLimit): number | undefined {
	const fraction = limit.amount.usedFraction;
	if (typeof fraction === "number" && Number.isFinite(fraction)) {
		// Clamp to 0..1 — providers occasionally report >100% (overage allowed).
		return Math.max(0, Math.min(1, fraction));
	}

	const used = limit.amount.used;
	const max = limit.amount.limit;
	if (typeof used === "number" && typeof max === "number" && max > 0) {
		return Math.max(0, Math.min(1, used / max));
	}

	return undefined;
}

/**
 * Resolve the threshold table for a given bucket: per-bucket override
 * from settings beats the default table; default table beats the
 * fallback `DEFAULT_TIER_THRESHOLDS`.
 */
export function resolveBucketThresholds(
	bucketId: string,
	overrides: Record<string, RouterTierThresholds> | undefined,
): RouterTierThresholds {
	if (overrides && bucketId in overrides) {
		const override = overrides[bucketId];
		if (override) return override;
	}
	if (bucketId in DEFAULT_BUCKET_THRESHOLDS) {
		const def = DEFAULT_BUCKET_THRESHOLDS[bucketId];
		if (def) return def;
	}
	return DEFAULT_TIER_THRESHOLDS;
}

/**
 * Map a utilisation pct to a tier given the bucket-specific thresholds.
 * Effective tier per bucket = highest tier whose threshold is crossed.
 */
export function tierFor(pct: number, thresholds: RouterTierThresholds): RouterTier {
	if (pct >= thresholds.confirm) return "confirm";
	if (pct >= thresholds.advise) return "advise";
	if (pct >= thresholds.warn) return "warn";
	return "ok";
}

const TIER_RANK: Record<RouterTier, number> = { ok: 0, warn: 1, advise: 2, confirm: 3 };

export function maxTier(a: RouterTier, b: RouterTier): RouterTier {
	return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

/**
 * TTL-cached usage lookup. One instance per session — the constructor
 * takes the session's `fetchUsageReports` callback; everything else
 * is pulled from the injected `Settings`.
 */
export class UsageCache {
	readonly #fetch: FetchUsageReports;
	readonly #settings?: Settings;
	readonly #now: () => number;

	#cached: { reports: UsageReport[]; fetchedAt: number } | undefined;
	#inflight: Promise<UsageReport[] | null> | undefined;

	constructor(fetch: FetchUsageReports, options: UsageCacheOptions = {}) {
		this.#fetch = fetch;
		this.#settings = options.settings;
		this.#now = options.now ?? (() => Date.now());
	}

	/**
	 * Trigger a refresh if the cache is empty or expired. Coalesces
	 * concurrent calls into a single in-flight fetch. Returns the
	 * report list (post-refresh) or `null` when fetching fails or is
	 * unavailable.
	 *
	 * Callers do not need to await this — `getProviderUtilization` is
	 * sync and reads from whatever the cache last had. `prime` is
	 * useful when you want to ensure the cache is fresh before the
	 * next sync read.
	 */
	async prime(): Promise<UsageReport[] | null> {
		if (this.#cached && !this.#isExpired()) return this.#cached.reports;
		return this.#refresh();
	}

	/**
	 * Force a refresh regardless of TTL. Coalesced with any in-flight
	 * refresh.
	 */
	async refresh(): Promise<UsageReport[] | null> {
		return this.#refresh();
	}

	#refresh(): Promise<UsageReport[] | null> {
		if (this.#inflight) return this.#inflight;
		this.#inflight = (async () => {
			try {
				const reports = await this.#fetch();
				if (reports !== null && reports !== undefined) {
					this.#cached = { reports, fetchedAt: this.#now() };
				}
				return reports;
			} catch {
				// Failed fetch does not poison the cache; previous report continues to
				// serve until TTL expiry. After expiry, getProviderUtilization returns
				// `undefined` (unknown), which the resolver MUST treat as non-throttled.
				return null;
			} finally {
				this.#inflight = undefined;
			}
		})();
		return this.#inflight;
	}

	#isExpired(): boolean {
		if (!this.#cached) return true;
		return this.#now() - this.#cached.fetchedAt >= this.#getTtlMs();
	}

	#getTtlMs(): number {
		const configured = this.#settings?.get("routing.usageCacheTtlMs");
		return typeof configured === "number" && configured > 0 ? configured : DEFAULT_USAGE_CACHE_TTL_MS;
	}

	/**
	 * Synchronous read against the cache. Multi-account providers resolve to
	 * the least-throttled reporting account: model-chain routing must preserve
	 * the provider while any sibling credential still has usable quota, then
	 * let AuthStorage's credential ranking pick that sibling. Returns
	 * `undefined` when:
	 * - The cache is empty (no successful fetch yet).
	 * - The cache is expired (treat as unknown until next refresh).
	 * - The provider has no report (not authenticated, no fetcher).
	 * - The provider's reports have no computable utilisation buckets.
	 *
	 * Callers MUST NOT penalise a provider on `undefined`.
	 */
	getProviderUtilization(providerId: string): ProviderUtilization | undefined {
		if (!this.#cached || this.#isExpired()) return undefined;
		const overrides = this.#settings?.get("routing.bucketThresholds") as
			| Record<string, RouterTierThresholds>
			| undefined;
		let best: ProviderUtilization | undefined;
		let bestTierRank = Number.POSITIVE_INFINITY;
		for (const report of this.#cached.reports) {
			if (report.provider !== providerId) continue;
			const utilization = computeWorstBucket(report);
			if (!utilization) continue;
			const thresholds = resolveBucketThresholds(utilization.worstBucketId, overrides);
			const tierRank = TIER_RANK[tierFor(utilization.worstBucketPct, thresholds)];
			if (
				tierRank < bestTierRank ||
				(tierRank === bestTierRank &&
					utilization.worstBucketPct < (best?.worstBucketPct ?? Number.POSITIVE_INFINITY))
			) {
				best = utilization;
				bestTierRank = tierRank;
			}
		}
		return best;
	}

	/**
	 * Synchronous read of the effective tier for a provider. Combines
	 * `getProviderUtilization` with the per-bucket threshold table.
	 * Returns `"ok"` when utilisation is unknown — the resolver treats
	 * that as the safe default.
	 */
	getProviderTier(providerId: string): RouterTier {
		const util = this.getProviderUtilization(providerId);
		if (!util) return "ok";
		const overrides = this.#settings?.get("routing.bucketThresholds") as
			| Record<string, RouterTierThresholds>
			| undefined;
		const thresholds = resolveBucketThresholds(util.worstBucketId, overrides);
		return tierFor(util.worstBucketPct, thresholds);
	}

	/**
	 * Get a list of all (provider, utilisation) pairs the cache knows
	 * about, for `/quota`-style dashboards. Returns an empty array when
	 * the cache is empty or expired.
	 */
	getAllUtilizations(): Array<{ provider: string; utilization: ProviderUtilization }> {
		if (!this.#cached || this.#isExpired()) return [];
		const out: Array<{ provider: string; utilization: ProviderUtilization }> = [];
		for (const report of this.#cached.reports) {
			const util = computeWorstBucket(report);
			if (util) out.push({ provider: report.provider, utilization: util });
		}
		return out;
	}

	/**
	 * Synchronous read of the full cached report for a provider, when
	 * the cache is fresh. When `identity` is supplied, only that account's
	 * report can match; a missing account report never falls back to a sibling.
	 * Returns `undefined` when the cache is empty, expired, or has no matching
	 * report. The status-line quota segment uses this to render every limit
	 * window, not just the worst bucket exposed by `getProviderUtilization`.
	 */
	getReport(providerId: string, identity?: OAuthAccountIdentity): UsageReport | undefined {
		if (!this.#cached || this.#isExpired()) return undefined;
		return this.#cached.reports.find(
			report => report.provider === providerId && (!identity || reportMatchesActiveAccount(report, identity)),
		);
	}

	/** Last fetch timestamp (ms epoch), or `undefined` if cache is empty. */
	get lastFetchedAt(): number | undefined {
		return this.#cached?.fetchedAt;
	}

	/** Whether the cached value (if any) is still within TTL. */
	get isFresh(): boolean {
		return this.#cached !== undefined && !this.#isExpired();
	}
}

// Re-exports — probe + routing surfaces for callers that don't want to
// reach into subpaths.
export * from "./probe";
export * from "./render-quota";
export * from "./routing";
