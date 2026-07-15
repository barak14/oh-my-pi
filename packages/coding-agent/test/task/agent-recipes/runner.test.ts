import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	parseRecipeInvocation,
	type RecipeAgentDispatcher,
	runAgentRecipe,
} from "../../../src/task/agent-recipes/runner";
import type { AgentRecipe } from "../../../src/task/agent-recipes/types";
import type { TaskParams } from "../../../src/task/types";

function makeRecipe(overrides: Partial<AgentRecipe> = {}): AgentRecipe {
	return {
		name: "aosp-debug-service",
		description: "Diagnose a stuck Android system service end-to-end",
		parameters: [{ name: "service", required: true }],
		agent: "explore",
		requires: [],
		body: "Investigate {{service}}.",
		source: "user",
		file: "/fake/aosp-debug-service.md",
		...overrides,
	};
}

interface DispatchCall {
	id: string;
	params: TaskParams;
}

function makeDispatcher(reply: string): { dispatcher: RecipeAgentDispatcher; calls: DispatchCall[] } {
	const calls: DispatchCall[] = [];
	const dispatcher: RecipeAgentDispatcher = {
		async execute(id, params) {
			calls.push({ id, params });
			return { content: [{ type: "text", text: reply }] };
		},
	};
	return { dispatcher, calls };
}

describe("parseRecipeInvocation", () => {
	it("parses name + key=value tokens", () => {
		expect(parseRecipeInvocation("aosp-debug-service service=mediaserver depth=2")).toEqual({
			name: "aosp-debug-service",
			args: { service: "mediaserver", depth: "2" },
		});
	});

	it("returns an empty name for an empty op", () => {
		expect(parseRecipeInvocation("")).toEqual({ name: "", args: {} });
	});

	it("ignores tokens without `=`", () => {
		expect(parseRecipeInvocation("name k=v stray")).toEqual({
			name: "name",
			args: { k: "v" },
		});
	});
});

describe("runAgentRecipe", () => {
	it("dispatches the expanded body to the named agent and buffers the reply", async () => {
		const recipe = makeRecipe();
		const { dispatcher, calls } = makeDispatcher("plan said done");
		const result = await runAgentRecipe({
			cwd: "/tmp",
			invocation: { name: recipe.name, args: { service: "mediaserver" } },
			recipes: [recipe],
			dispatcher,
			toolCallId: "rcp-1",
		});
		expect(result.error).toBeNull();
		expect(result.output).toBe("plan said done");
		expect(result.steps).toEqual([{ stepIndex: 0, agent: "explore", output: "plan said done" }]);
		expect(calls).toHaveLength(1);
		expect(calls[0].id).toBe("rcp-1");
		expect(calls[0].params.agent).toBe("explore");
		expect(calls[0].params.tasks?.[0]?.task).toBe("Investigate mediaserver.");
		expect(calls[0].params.tasks?.[0]?.name).toBe("Recipe");
	});

	it("returns a structured error when the recipe name is unknown", async () => {
		const { dispatcher, calls } = makeDispatcher("unused");
		const result = await runAgentRecipe({
			cwd: "/tmp",
			invocation: { name: "nope", args: {} },
			recipes: [makeRecipe()],
			dispatcher,
			toolCallId: "rcp-2",
		});
		expect(result.error).toContain("unknown agent recipe");
		expect(result.output).toBe("");
		expect(calls).toHaveLength(0);
	});

	it("returns a structured error when a required arg is missing", async () => {
		const { dispatcher, calls } = makeDispatcher("unused");
		const recipe = makeRecipe();
		const result = await runAgentRecipe({
			cwd: "/tmp",
			invocation: { name: recipe.name, args: {} },
			recipes: [recipe],
			dispatcher,
			toolCallId: "rcp-3",
		});
		expect(result.error).toContain("missing required parameter");
		expect(result.error).toContain("service");
		expect(calls).toHaveLength(0);
	});

	it("returns a structured error when a precondition is not met", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-recipes-runner-"));
		try {
			const { dispatcher, calls } = makeDispatcher("unused");
			const recipe = makeRecipe({ requires: ["workspace_has_aosp_layout"] });
			const result = await runAgentRecipe({
				cwd: tempDir,
				invocation: { name: recipe.name, args: { service: "x" } },
				recipes: [recipe],
				dispatcher,
				toolCallId: "rcp-4",
			});
			expect(result.error).toContain("precondition `workspace_has_aosp_layout` not satisfied");
			expect(calls).toHaveLength(0);
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("dispatches when a known precondition is satisfied", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-recipes-runner-ok-"));
		try {
			await fs.mkdir(path.join(tempDir, ".repo"), { recursive: true });
			const { dispatcher, calls } = makeDispatcher("ok");
			const recipe = makeRecipe({ requires: ["workspace_has_aosp_layout"] });
			const result = await runAgentRecipe({
				cwd: tempDir,
				invocation: { name: recipe.name, args: { service: "x" } },
				recipes: [recipe],
				dispatcher,
				toolCallId: "rcp-5",
			});
			expect(result.error).toBeNull();
			expect(result.output).toBe("ok");
			expect(calls).toHaveLength(1);
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("returns a structured error when the body references an unknown placeholder", async () => {
		const recipe = makeRecipe({ body: "Hello {{stranger}}." });
		const { dispatcher, calls } = makeDispatcher("unused");
		const result = await runAgentRecipe({
			cwd: "/tmp",
			invocation: { name: recipe.name, args: { service: "x" } },
			recipes: [recipe],
			dispatcher,
			toolCallId: "rcp-6",
		});
		expect(result.error).toContain("unknown placeholder");
		expect(calls).toHaveLength(0);
	});
});
