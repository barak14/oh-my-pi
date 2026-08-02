import { describe, expect, it } from "bun:test";
import type { AgentSession } from "../session/agent-session";
import { enterPlanMode, exitPlanMode, planModeAvailable, shouldArmPlanOnStartup } from "./controller";
import type { PlanModeState } from "./state";

interface ModeChange {
	mode: string;
	data?: Record<string, unknown>;
}

interface FakeOptions {
	settings?: Record<string, unknown>;
	tools?: string[];
	hasWrite?: boolean;
	messages?: number;
	entries?: { type: string }[];
	planReferencePath?: string | undefined;
	/** Make the plan tool swap fail, so the rollback path runs. */
	toolSwapError?: Error;
}

/**
 * The controller touches a narrow, well-defined slice of AgentSession; faking
 * exactly that slice keeps these tests about the transition rather than about
 * standing up an agent.
 */
function fakeSession(options: FakeOptions = {}) {
	const modeChanges: ModeChange[] = [];
	let planState: PlanModeState | undefined;
	let activeTools = options.tools ?? ["read", "edit"];
	let proposalHandler: unknown = "unset";
	let planStateAtToolSwap: PlanModeState | undefined | "unset" = "unset";
	const settings = options.settings ?? {};

	const session = {
		settings: {
			get: (key: string) => settings[key],
		},
		sessionManager: {
			buildSessionContext: () => ({ messages: new Array(options.messages ?? 0).fill(null) }),
			getEntries: () => options.entries ?? [],
			appendModeChange: (mode: string, data?: Record<string, unknown>) => {
				modeChanges.push({ mode, data });
				return "entry-id";
			},
		},
		getPlanReferencePath: () => options.planReferencePath,
		getEnabledToolNames: () => [...activeTools],
		hasBuiltInTool: (name: string) => (options.hasWrite ?? true) && name === "write",
		setActiveToolsByName: async (names: string[]) => {
			planStateAtToolSwap = planState;
			if (options.toolSwapError) throw options.toolSwapError;
			activeTools = [...names];
		},
		getPlanModeState: () => planState,
		setPlanModeState: (state: PlanModeState | undefined) => {
			planState = state;
		},
		setPlanProposalHandler: (handler: unknown) => {
			proposalHandler = handler;
		},
		preparePlanForReview: async () => ({ details: undefined }),
		resolveRoleModelWithThinking: () => ({ model: undefined }),
		isStreaming: false,
		model: undefined,
		sendPlanModeContext: async () => undefined,
	};

	return {
		session: session as unknown as AgentSession,
		modeChanges,
		planState: () => planState,
		activeTools: () => activeTools,
		proposalHandler: () => proposalHandler,
		planStateAtToolSwap: () => planStateAtToolSwap,
	};
}

describe("enterPlanMode", () => {
	it("activates write alongside the existing tools and records the captured set", async () => {
		const fake = fakeSession({ tools: ["read", "edit"] });

		const result = await enterPlanMode(fake.session);

		expect(result.previousTools).toEqual(["read", "edit"]);
		expect(fake.activeTools()).toEqual(["read", "edit", "write"]);
		// The captured set rides along in plan state so exit needs no bookkeeping.
		expect(fake.planState()?.previousTools).toEqual(["read", "edit"]);
	});

	it("leaves the tool set alone when write is not a built-in", async () => {
		const fake = fakeSession({ tools: ["read"], hasWrite: false });

		await enterPlanMode(fake.session);

		expect(fake.activeTools()).toEqual(["read"]);
	});

	it("publishes plan state before the tool swap so Code Mode keeps write mounted", async () => {
		const fake = fakeSession({ planReferencePath: "local://DESIGN.md" });

		await enterPlanMode(fake.session);

		// Code Mode partitions the direct surface from plan state, so a swap that
		// ran first would drop `write` and break plan approval (xd://propose).
		const observed = fake.planStateAtToolSwap();
		expect(observed).not.toBe("unset");
		expect(observed).toMatchObject({ enabled: true, planFilePath: "local://DESIGN.md" });
	});

	it("rolls plan state back when the tool swap fails", async () => {
		const fake = fakeSession({ toolSwapError: new Error("tool swap rejected") });

		await expect(enterPlanMode(fake.session)).rejects.toThrow("tool swap rejected");

		expect(fake.planState()).toBeUndefined();
		expect(fake.proposalHandler()).toBe("unset");
		expect(fake.modeChanges).toEqual([]);
	});

	it("journals the plan mode change with the resolved plan file", async () => {
		const fake = fakeSession({ planReferencePath: "local://DESIGN.md" });

		const result = await enterPlanMode(fake.session);

		expect(result.planFilePath).toBe("local://DESIGN.md");
		expect(fake.modeChanges).toEqual([{ mode: "plan", data: { planFilePath: "local://DESIGN.md" } }]);
	});

	it("falls back to local://PLAN.md when the session has no plan reference", async () => {
		const fake = fakeSession({ planReferencePath: undefined });

		expect((await enterPlanMode(fake.session)).planFilePath).toBe("local://PLAN.md");
	});

	it("is idempotent, so a repeat entry cannot overwrite the captured tools", async () => {
		const fake = fakeSession({ tools: ["read"] });

		await enterPlanMode(fake.session);
		const second = await enterPlanMode(fake.session);

		// A naive re-entry would capture ["read", "write"] and strand write on exit.
		expect(second.previousTools).toEqual(["read"]);
		expect(fake.modeChanges).toHaveLength(1);
	});
});

describe("exitPlanMode", () => {
	it("restores the captured tools and clears plan state", async () => {
		const fake = fakeSession({ tools: ["read", "edit"] });
		await enterPlanMode(fake.session);

		await exitPlanMode(fake.session);

		expect(fake.activeTools()).toEqual(["read", "edit"]);
		expect(fake.planState()).toBeUndefined();
		expect(fake.proposalHandler()).toBeNull();
		expect(fake.modeChanges.at(-1)).toEqual({ mode: "none", data: undefined });
	});

	it("records a paused exit as plan_paused", async () => {
		const fake = fakeSession();
		await enterPlanMode(fake.session);

		await exitPlanMode(fake.session, { paused: true });

		expect(fake.modeChanges.at(-1)).toEqual({ mode: "plan_paused", data: undefined });
	});

	it("does nothing when plan mode was never entered", async () => {
		const fake = fakeSession();

		await exitPlanMode(fake.session);

		expect(fake.modeChanges).toEqual([]);
	});
});

describe("shouldArmPlanOnStartup", () => {
	const armed = { "plan.enabled": true, "plan.defaultOnStartup": true };

	it("arms a fresh session when both settings are on", () => {
		expect(shouldArmPlanOnStartup(fakeSession({ settings: armed }).session)).toBe(true);
	});

	it("stays off unless opted in", () => {
		const settings = { "plan.enabled": true, "plan.defaultOnStartup": false };
		expect(shouldArmPlanOnStartup(fakeSession({ settings }).session)).toBe(false);
	});

	it("stays off when plan mode is disabled outright", () => {
		const settings = { "plan.enabled": false, "plan.defaultOnStartup": true };
		expect(shouldArmPlanOnStartup(fakeSession({ settings }).session)).toBe(false);
	});

	it("skips a session that already has conversation", () => {
		expect(shouldArmPlanOnStartup(fakeSession({ settings: armed, messages: 2 }).session)).toBe(false);
	});

	it("skips a session that already chose a mode", () => {
		const fake = fakeSession({ settings: armed, entries: [{ type: "mode_change" }] });
		expect(shouldArmPlanOnStartup(fake.session)).toBe(false);
	});
});

describe("planModeAvailable", () => {
	it("mirrors the plan.enabled setting", () => {
		expect(planModeAvailable(fakeSession({ settings: { "plan.enabled": true } }).session)).toBe(true);
		expect(planModeAvailable(fakeSession({ settings: { "plan.enabled": false } }).session)).toBe(false);
	});
});
