/**
 * Session-level plan mode entry and exit.
 *
 * Plan mode grew up inside the TUI, so the rich flow — status line, plan review
 * overlay, deferred model switches that have to survive an in-flight stream —
 * still lives in `modes/interactive-mode.ts`. Everything a *headless* caller
 * needs is session-level though: the tool swap, the plan state, the proposal
 * handler, the journal entry and the plan-role model. That core lives here so
 * print mode, the serve/RPC surface and the TUI all drive the same transition.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { resolvePlanModelTransition } from "./model-transition";

const DEFAULT_PLAN_FILE = "local://PLAN.md";

export interface EnterPlanModeOptions {
	planFilePath?: string;
	workflow?: "parallel" | "iterative";
	/** Marks a re-entry so the plan prompt can acknowledge earlier planning. */
	reentry?: boolean;
	/**
	 * Switch to the configured `plan` model role. The TUI opts out: it owns a
	 * deferred switch that has to survive an in-flight stream, and a restore
	 * path that has to put the pre-plan model back.
	 */
	applyPlanModel?: boolean;
	/**
	 * Steer the plan-mode context into a stream that is already running.
	 */
	steerWhenStreaming?: boolean;
	/**
	 * Fold an approved plan's final path back into plan state and the journal.
	 * The TUI opts out — `handlePlanApproval` already does it, and doing both
	 * would journal the mode change twice.
	 */
	promoteApprovedPlanPath?: boolean;
}

export interface EnterPlanModeResult {
	planFilePath: string;
	/** The active tool set captured before the swap, so a later exit can restore it. */
	previousTools: string[];
}

/** True while plan mode is switched on at all (the `plan.enabled` setting). */
export function planModeAvailable(session: AgentSession): boolean {
	try {
		return session.settings.get("plan.enabled") === true;
	} catch {
		return false;
	}
}

/**
 * Whether a freshly created session should open in plan mode. Mirrors the
 * check the TUI runs during startup: opt-in setting, plan mode available, and
 * a session nobody has spoken to or already put in an explicit mode.
 */
export function shouldArmPlanOnStartup(session: AgentSession): boolean {
	try {
		if (!session.settings.get("plan.defaultOnStartup")) return false;
		if (!session.settings.get("plan.enabled")) return false;
	} catch {
		return false;
	}
	if (session.sessionManager.buildSessionContext().messages.length > 0) return false;
	return !session.sessionManager.getEntries().some(entry => entry.type === "mode_change");
}

/**
 * Put `session` into plan mode. Idempotent: a session already in plan mode is
 * returned untouched so a double toggle cannot lose the captured tool set.
 */
export async function enterPlanMode(
	session: AgentSession,
	options: EnterPlanModeOptions = {},
): Promise<EnterPlanModeResult> {
	const existing = session.getPlanModeState();
	if (existing?.enabled) {
		return { planFilePath: existing.planFilePath, previousTools: existing.previousTools ?? [] };
	}

	// `getPlanReferencePath()` returns "" until a plan is actually approved, so
	// this has to be a falsy check: `??` would hand plan mode an empty path on
	// every fresh session.
	const planFilePath = options.planFilePath || session.getPlanReferencePath() || DEFAULT_PLAN_FILE;
	const previousTools = session.getEnabledToolNames();
	// `plan-mode-active.md` tells the agent to draft the plan with `write` and
	// refine it with `edit`, and plan approval is itself a `write` to
	// `xd://propose` — so `write` must be active. Only re-activate the built-in:
	// a shadowing extension tool of the same name must stay inactive because
	// plan mode's read-only guarantee leans on the built-in write/edit guard.
	const planTools = session.hasBuiltInTool("write") ? [...new Set([...previousTools, "write"])] : previousTools;

	// Plan mode state must land before the tool partition: under Code Mode the
	// direct surface keeps `write` only while a transport needs it, and plan
	// approval is a top-level `write` to `xd://propose`.
	session.setPlanModeState({
		enabled: true,
		planFilePath,
		workflow: options.workflow ?? "parallel",
		reentry: options.reentry,
		previousTools,
	});
	try {
		await session.setActiveToolsByName(planTools);
	} catch (error) {
		session.setPlanModeState(existing);
		throw error;
	}
	session.setPlanProposalHandler(async title => {
		const result = await session.preparePlanForReview(title);
		const details = result.details;
		if (details && options.promoteApprovedPlanPath !== false) {
			const state = session.getPlanModeState();
			if (state?.enabled) session.setPlanModeState({ ...state, planFilePath: details.planFilePath });
			session.sessionManager.appendModeChange("plan", { planFilePath: details.planFilePath });
		}
		return result;
	});
	// Steer before journalling, so a plan entered mid-stream keeps the TUI's
	// original entry order (context message, then the mode change).
	if (options.steerWhenStreaming && session.isStreaming) {
		await session.sendPlanModeContext({ deliverAs: "steer" });
	}
	session.sessionManager.appendModeChange("plan", { planFilePath });
	if (options.applyPlanModel) await applyPlanModel(session);

	return { planFilePath, previousTools };
}

/** Move the session onto the configured `plan` model role, best effort. */
async function applyPlanModel(session: AgentSession): Promise<void> {
	const resolved = session.resolveRoleModelWithThinking("plan");
	if (!resolved.model) return;
	const transition = resolvePlanModelTransition(session.model, resolved, session.isStreaming);
	if (transition.kind === "thinking") {
		session.setThinkingLevel(transition.thinkingLevel);
		return;
	}
	if (transition.kind !== "apply" || transition.deferred) return;
	try {
		await session.setModelTemporary(transition.model, transition.thinkingLevel);
	} catch (error) {
		logger.warn("Failed to switch to the plan model", { error: String(error) });
	}
}

export interface ExitPlanModeOptions {
	/** Record the session as `plan_paused` rather than clearing the mode. */
	paused?: boolean;
	/** Restore this tool set instead of the one captured on entry. */
	previousTools?: string[];
}

/**
 * Leave plan mode, restoring the tool set captured on entry. Idempotent.
 *
 * The TUI keeps its own exit: it additionally restores the pre-plan model and
 * rolls the whole transition back if the tool restore throws, neither of which
 * a headless caller can act on.
 */
export async function exitPlanMode(session: AgentSession, options: ExitPlanModeOptions = {}): Promise<void> {
	const state = session.getPlanModeState();
	if (!state?.enabled) return;
	const previousTools = options.previousTools ?? state.previousTools;
	session.setPlanModeState(undefined);
	try {
		if (previousTools !== undefined) await session.setActiveToolsByName(previousTools);
	} finally {
		session.setPlanProposalHandler(null);
		session.sessionManager.appendModeChange(options.paused ? "plan_paused" : "none");
	}
}
