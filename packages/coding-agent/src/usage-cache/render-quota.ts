/**
 * Phase 4 — `/quota` dashboard renderer.
 *
 * Produces a markdown-formatted summary of:
 * - per-provider utilisation (worst bucket, tier, reset countdown)
 * - per-role configured chain with the routing decision the resolver
 *   would make right now if asked
 * - effective per-role policy (global vs policyPerRole override)
 *
 * Pure function over `UsageReport[]` + `Settings`. No side effects;
 * the caller owns rendering the resulting markdown into the chat
 * container or piping it elsewhere.
 */

import type { UsageReport } from "@oh-my-pi/pi-ai";
import type { Settings } from "../config/settings";
import { ROUTING_POLICIES, type RoutingPolicy } from "../config/settings-schema";
import { computeBucketPct, type RouterTier, type UsageCache } from ".";
import type { LocalProbeCache } from "./probe";
import { resolveRouting } from "./routing";

const TIER_LABEL: Record<RouterTier, string> = {
	ok: "ok",
	warn: "warn",
	advise: "advise",
	confirm: "confirm",
};

const TIER_GLYPH: Record<RouterTier, string> = {
	ok: "",
	warn: " ⚠",
	advise: " ⚠⚠",
	confirm: " ⚠⚠⚠",
};

export interface RenderQuotaOptions {
	reports: UsageReport[];
	settings: Settings;
	usageCache?: UsageCache;
	probeCache?: LocalProbeCache;
	now?: number;
}

export function renderQuotaDashboard(options: RenderQuotaOptions): string {
	const { reports, settings, usageCache, probeCache } = options;
	const now = options.now ?? Date.now();

	const lines: string[] = [];
	lines.push("## Quota status");
	if (reports.length === 0) {
		lines.push("");
		lines.push("_No usage data — providers without OAuth/usage endpoints don't surface here._");
	} else {
		lines.push("");
		for (const report of reports) {
			lines.push(renderProviderLine(report, now));
		}
	}

	lines.push("");
	lines.push("## Roles");
	lines.push("");
	const roleRows = renderRoleTable(settings, usageCache, probeCache);
	if (roleRows.length === 0) {
		lines.push("_No `modelRoles` configured. Set roles via `/model` or `~/.omp/config.json`._");
	} else {
		lines.push("| Role | Chain | Policy | Effective |");
		lines.push("|---|---|---|---|");
		for (const row of roleRows) lines.push(row);
	}

	const globalPolicy = settings.get("routing.policy") as RoutingPolicy;
	lines.push("");
	lines.push(`_Global policy: \`${globalPolicy}\` — change via \`routing.policy\` setting._`);

	return lines.join("\n");
}

function renderProviderLine(report: UsageReport, now: number): string {
	let worst: { pct: number; label: string; resetsAt: number | undefined; tier: RouterTier } | undefined;

	for (const limit of report.limits) {
		const pct = computeBucketPct(limit);
		if (pct === undefined) continue;
		// Approximate tier without going through the cache — for the
		// dashboard we just want to glyph it; resolver still owns the
		// real routing decision.
		const tier = approximateTier(pct);
		if (!worst || pct > worst.pct) {
			worst = { pct, label: limit.label, resetsAt: limit.window?.resetsAt, tier };
		}
	}

	if (!worst) {
		return `**${report.provider}** — no computable utilisation`;
	}

	const pctLabel = `${Math.round(worst.pct * 100)}%`;
	const resetSegment = worst.resetsAt ? `, resets ${formatRelative(worst.resetsAt - now)}` : "";
	return `**${report.provider}** — ${worst.label} at ${pctLabel} [${TIER_LABEL[worst.tier]}${TIER_GLYPH[worst.tier]}]${resetSegment}`;
}

function renderRoleTable(
	settings: Settings,
	usageCache: UsageCache | undefined,
	probeCache: LocalProbeCache | undefined,
): string[] {
	const rows: string[] = [];
	const roles = settings.getModelRoles();
	const policyPerRole = (settings.get("routing.policyPerRole") as Record<string, RoutingPolicy>) ?? {};

	for (const role of Object.keys(roles)) {
		const chain = settings.getModelRoleChain(role) ?? [];
		if (chain.length === 0) continue;

		const decision = resolveRouting({
			chain,
			role,
			settings,
			usageCache,
			probeCache,
		});

		const chainStr = chain.length === 1 ? `\`${chain[0]}\`` : chain.map(c => `\`${c}\``).join(" → ");

		const rolePolicyOverride = policyPerRole[role];
		const policyStr =
			rolePolicyOverride && (ROUTING_POLICIES as readonly string[]).includes(rolePolicyOverride)
				? `${rolePolicyOverride} (override)`
				: decision.policy;

		const effective = renderEffective(decision.entries.find(e => e.reason === "selected"));

		rows.push(`| \`${role}\` | ${chainStr} | ${policyStr} | ${effective} |`);
	}

	return rows;
}

function renderEffective(
	selected:
		| { tier: RouterTier; pattern: string; utilization?: { worstBucketPct: number; worstBucketLabel: string } }
		| undefined,
): string {
	if (!selected) return "—";
	const tier = selected.tier;
	const tierLabel = `${TIER_LABEL[tier]}${TIER_GLYPH[tier]}`;
	if (tier === "ok") return tierLabel;
	const util = selected.utilization;
	if (util) {
		const pct = Math.round(util.worstBucketPct * 100);
		return `${tierLabel} — ${util.worstBucketLabel} ${pct}%`;
	}
	return tierLabel;
}

/** Heuristic mapping pct → tier when we don't have the per-bucket override table at hand. */
function approximateTier(pct: number): RouterTier {
	if (pct >= 0.95) return "confirm";
	if (pct >= 0.85) return "advise";
	if (pct >= 0.75) return "warn";
	return "ok";
}

function formatRelative(deltaMs: number): string {
	if (deltaMs <= 0) return "now";
	const minutes = Math.floor(deltaMs / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		const remMin = minutes % 60;
		return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
	}
	const days = Math.floor(hours / 24);
	const remHours = hours % 24;
	return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}
