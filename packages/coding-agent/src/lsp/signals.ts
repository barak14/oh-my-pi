/**
 * Grounded-direction signals — structured output schema and enforcement utilities.
 *
 * Every `lsp` action that emits structured JSON (schema: 1) embeds these four fields:
 *   provenance / exhaustiveness / next_step / fall_through
 *
 * Protocol actions that still return plain text append a compact text
 * trailer via {@link formatSignalTrailer}.
 *
 * Decisions:
 *  - schema: 1 field is cheap versioning insurance; bump only on breaking shape changes.
 *  - Unknown utilisation defaults to confidence: "unknown" — never penalised.
 *  - NEXT_STEP_HINT content is hand-authored per action. No LLM generation.
 *  - Enforcement: tool added without signals (or explicit `signals: "n/a"`) fails review.
 */

// =============================================================================
// Schema versioning
// =============================================================================

export const SIGNALS_SCHEMA_VERSION = 1 as const;

// =============================================================================
// Signal types
// =============================================================================

/** How confident the result is in the data returned. */
export type SignalConfidence = "high" | "medium" | "low" | "unknown";

/** Primary data source for the result. */
export type SignalSource = "lsp" | "grep" | "index" | "cache" | "inference";

/** Scope over which the result was computed. */
export type SignalScope = "workspace" | "file" | "project";

/**
 * Provenance — answers "where did this data come from and how trustworthy is it?"
 *
 *   [source=lsp confidence=high partial=false scope=workspace]
 */
export interface Provenance {
	source: SignalSource;
	confidence: SignalConfidence;
	/** True when the LSP was still indexing and the result may be incomplete. */
	partial: boolean;
	scope: SignalScope;
}

/**
 * Exhaustiveness — answers "is this everything, or did we cap/truncate?"
 *
 *   (exhaustive — all sites shown)          ← all results returned
 *   (filtered to N of M)                    ← result capped
 *   (partial — <reason>)                    ← incomplete due to timeout / infra gap
 */
export type ExhaustivenessKind =
	| { kind: "exhaustive" }
	| { kind: "filtered"; shown: number; total: number }
	| { kind: "partial"; reason: string };

/**
 * The four grounded-direction signals embedded in every structured lsp result.
 *
 * `schema` is the versioning field — bump only on breaking shape changes.
 * Fields are optional; omitted signals are not rendered in trailers.
 */
export interface GroundedSignals {
	schema: typeof SIGNALS_SCHEMA_VERSION;
	provenance?: Provenance;
	exhaustiveness?: ExhaustivenessKind;
	/**
	 * Hand-authored next-step hint with exact args the model can copy-paste.
	 * Example: "lsp call_hierarchy(symbol: 'MyClass.method', direction: 'in')"
	 */
	next_step?: string;
	/**
	 * Instruction to fall back to when infrastructure failed.
	 * Example: "search(pattern: 'Java_com_example_MyClass_doThing', paths: ['./'])"
	 */
	fall_through?: string;
}

// =============================================================================
// Provenance builders
// =============================================================================

/** Full LSP result — high confidence, workspace-wide, optionally partial. */
export function provenanceLsp(partial = false, scope: SignalScope = "workspace"): Provenance {
	return { source: "lsp", confidence: "high", partial, scope };
}

/** Grep-derived result — medium confidence, workspace-wide. */
export function provenanceGrep(): Provenance {
	return { source: "grep", confidence: "medium", partial: false, scope: "workspace" };
}

/**
 * Pre-built index result — high confidence but potentially stale.
 * Used for Android BP, class-index, sepolicy, etc.
 */
export function provenanceIndex(partial = false): Provenance {
	return { source: "index", confidence: "high", partial, scope: "workspace" };
}

/** Unknown — no data could be gathered; never penalise the source. */
export function provenanceUnknown(): Provenance {
	return { source: "inference", confidence: "unknown", partial: true, scope: "workspace" };
}

// =============================================================================
// Exhaustiveness builders
// =============================================================================

/** All results returned; none truncated. */
export function exhaustiveAll(): ExhaustivenessKind {
	return { kind: "exhaustive" };
}

/**
 * Result was capped at `shown` of `total` available sites.
 * The model should widen (increase depth, remove filters) if needed.
 */
export function exhaustiveFiltered(shown: number, total: number): ExhaustivenessKind {
	if (shown >= total) return exhaustiveAll();
	return { kind: "filtered", shown, total };
}

/** Result is known to be incomplete — timeout, missing infra, etc. */
export function exhaustivePartial(reason: string): ExhaustivenessKind {
	return { kind: "partial", reason };
}

// =============================================================================
// Text trailer for prose outputs
// =============================================================================

/**
 * Format a compact signal trailer suitable for appending to plain-text
 * protocol-action outputs (JNI, HIDL, gRPC, AIDL).
 *
 * Returns an empty string when no signals are provided.
 */
export function formatSignalTrailer(signals: Partial<Omit<GroundedSignals, "schema">>): string {
	const parts: string[] = [];

	if (signals.provenance) {
		const p = signals.provenance;
		parts.push(`[source=${p.source} confidence=${p.confidence} partial=${p.partial} scope=${p.scope}]`);
	}

	if (signals.exhaustiveness) {
		const e = signals.exhaustiveness;
		if (e.kind === "exhaustive") {
			parts.push("(exhaustive — all sites shown)");
		} else if (e.kind === "filtered") {
			parts.push(`(filtered to ${e.shown} of ${e.total})`);
		} else {
			parts.push(`(partial — ${e.reason})`);
		}
	}

	if (signals.next_step) {
		parts.push(`Next: ${signals.next_step}`);
	}

	if (signals.fall_through) {
		parts.push(`Fallback: ${signals.fall_through}`);
	}

	return parts.length > 0 ? `\n\n${parts.join("\n")}` : "";
}

// =============================================================================
// Structured result base
// =============================================================================

/**
 * Base shape for any structured lsp action result (schema: 1).
 * Extend with action-specific fields.
 */
export interface StructuredLspResult extends GroundedSignals {
	schema: typeof SIGNALS_SCHEMA_VERSION;
	/** Discriminator — matches the action name. */
	action: string;
}
