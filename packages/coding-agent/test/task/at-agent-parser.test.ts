import { describe, expect, it } from "bun:test";
import {
	type AtAgentDispatcher,
	buildAtAgentTaskParams,
	dispatchAtAgentIfMatch,
	parseAtAgent,
} from "../../src/task/at-agent-parser";
import type { TaskParams } from "../../src/task/types";

const KNOWN = new Set(["plan", "explore", "code-reviewer", "quick_task"]);

describe("parseAtAgent", () => {
	it("matches at the start of the prompt", () => {
		expect(parseAtAgent("@plan refactor X", KNOWN)).toEqual({ agent: "plan", rest: "refactor X" });
	});

	it("returns null for an unknown agent name", () => {
		expect(parseAtAgent("@unknown-name foo", KNOWN)).toBeNull();
	});

	it("does not match mid-prompt", () => {
		expect(parseAtAgent("Hello @plan refactor X", KNOWN)).toBeNull();
	});

	it("tolerates leading whitespace", () => {
		expect(parseAtAgent("   @plan refactor X", KNOWN)).toEqual({ agent: "plan", rest: "refactor X" });
	});

	it("accepts a newline as the separator", () => {
		expect(parseAtAgent("@plan\nrefactor X", KNOWN)).toEqual({ agent: "plan", rest: "refactor X" });
	});

	it("accepts a colon as the separator", () => {
		expect(parseAtAgent("@plan: refactor X", KNOWN)).toEqual({ agent: "plan", rest: "refactor X" });
	});

	it("returns an empty body for a bare `@plan`", () => {
		expect(parseAtAgent("@plan", KNOWN)).toEqual({ agent: "plan", rest: "" });
	});

	it("returns an empty body when only whitespace follows the name", () => {
		expect(parseAtAgent("@plan   ", KNOWN)).toEqual({ agent: "plan", rest: "" });
		expect(parseAtAgent("@plan:\n", KNOWN)).toEqual({ agent: "plan", rest: "" });
	});

	it("ignores email-shaped strings", () => {
		// Mid-prompt `@plan.com` and the prompt does not start with `@`.
		expect(parseAtAgent("email@plan.com analyze", KNOWN)).toBeNull();
	});

	it("rejects an at-prefix terminated by a non-separator (`.`)", () => {
		// `@plan.com` at column 0 — `plan.com` is not a known name; the `.`
		// terminates the candidate so the lookup of `plan` fails the
		// separator gate and the prompt passes through.
		expect(parseAtAgent("@plan.com analyze", KNOWN)).toBeNull();
	});

	it("matches case-sensitively against knownAgents", () => {
		expect(parseAtAgent("@Plan refactor X", KNOWN)).toBeNull();
		expect(parseAtAgent("@plan refactor X", KNOWN)).not.toBeNull();
	});

	it("matches a hyphenated agent name", () => {
		expect(parseAtAgent("@code-reviewer audit src/foo.ts", KNOWN)).toEqual({
			agent: "code-reviewer",
			rest: "audit src/foo.ts",
		});
	});

	it("matches an underscored agent name", () => {
		expect(parseAtAgent("@quick_task fix the typo", KNOWN)).toEqual({
			agent: "quick_task",
			rest: "fix the typo",
		});
	});

	it("preserves multi-line bodies after the separator", () => {
		const out = parseAtAgent("@plan\nfirst line\nsecond line", KNOWN);
		expect(out).toEqual({ agent: "plan", rest: "first line\nsecond line" });
	});
});

describe("buildAtAgentTaskParams", () => {
	it("synthesizes a single-task TaskParams batch with the matched body", () => {
		const params = buildAtAgentTaskParams({ agent: "plan", rest: "refactor X" });
		expect(params.agent).toBe("plan");
		expect(params.tasks).toHaveLength(1);
		expect(params.tasks?.[0]?.task).toBe("refactor X");
		expect(params.tasks?.[0]?.name).toBe("AtAgent");
	});

	it("preserves an empty body verbatim", () => {
		const params = buildAtAgentTaskParams({ agent: "plan", rest: "" });
		expect(params.tasks?.[0]?.task).toBe("");
	});
});

describe("dispatchAtAgentIfMatch", () => {
	it("invokes the dispatcher with the synthesized TaskParams and returns the buffered text", async () => {
		const calls: Array<{ id: string; params: TaskParams }> = [];
		const dispatcher: AtAgentDispatcher = {
			async execute(id, params) {
				calls.push({ id, params });
				return { content: [{ type: "text", text: "plan said hi" }] };
			},
		};

		const outcome = await dispatchAtAgentIfMatch({
			text: "@plan refactor X",
			knownAgents: KNOWN,
			toolCallId: "at-agent-1",
			dispatcher,
		});

		expect(outcome).toEqual({
			matched: true,
			agent: "plan",
			rest: "refactor X",
			resultText: "plan said hi",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].id).toBe("at-agent-1");
		expect(calls[0].params.agent).toBe("plan");
		expect(calls[0].params.tasks?.[0]?.task).toBe("refactor X");
	});

	it("returns matched:false without invoking the dispatcher when no @agent prefix matches", async () => {
		let called = false;
		const dispatcher: AtAgentDispatcher = {
			async execute() {
				called = true;
				return { content: [] };
			},
		};

		const outcome = await dispatchAtAgentIfMatch({
			text: "Hello @plan refactor X",
			knownAgents: KNOWN,
			toolCallId: "at-agent-2",
			dispatcher,
		});

		expect(outcome).toEqual({ matched: false });
		expect(called).toBe(false);
	});
});
