import { describe, expect, it } from "bun:test";
import type { AgentRecipe, RecipeParameter } from "../../../src/task/agent-recipes/types";
import { validateInvocation } from "../../../src/task/agent-recipes/validator";

function makeRecipe(parameters: RecipeParameter[]): AgentRecipe {
	return {
		name: "r",
		description: "d",
		parameters,
		agent: "explore",
		requires: [],
		body: "",
		source: "user",
		file: "/fake/r.md",
	};
}

describe("validateInvocation", () => {
	it("accepts a recipe with no parameters and no args", () => {
		const recipe = makeRecipe([]);
		expect(validateInvocation(recipe, { name: "r", args: {} })).toEqual({
			valid: true,
			missing: [],
			unknown: [],
		});
	});

	it("accepts when all required parameters are provided", () => {
		const recipe = makeRecipe([
			{ name: "service", required: true },
			{ name: "depth", required: false },
		]);
		const report = validateInvocation(recipe, { name: "r", args: { service: "mediaserver" } });
		expect(report.valid).toBe(true);
		expect(report.missing).toEqual([]);
	});

	it("reports missing required parameters", () => {
		const recipe = makeRecipe([
			{ name: "service", required: true },
			{ name: "target", required: true },
		]);
		const report = validateInvocation(recipe, { name: "r", args: { service: "x" } });
		expect(report.valid).toBe(false);
		expect(report.missing).toEqual(["target"]);
	});

	it("flags unknown args without invalidating", () => {
		const recipe = makeRecipe([{ name: "service", required: true }]);
		const report = validateInvocation(recipe, {
			name: "r",
			args: { service: "x", extraneous: "y" },
		});
		expect(report.valid).toBe(true);
		expect(report.unknown).toEqual(["extraneous"]);
	});

	it("matches parameter names case-sensitively", () => {
		const recipe = makeRecipe([{ name: "Service", required: true }]);
		const report = validateInvocation(recipe, { name: "r", args: { service: "x" } });
		expect(report.valid).toBe(false);
		expect(report.missing).toEqual(["Service"]);
		expect(report.unknown).toEqual(["service"]);
	});

	it("treats a default value as satisfying a required parameter", () => {
		const recipe = makeRecipe([{ name: "depth", required: true, default: "2" }]);
		const report = validateInvocation(recipe, { name: "r", args: {} });
		expect(report.valid).toBe(true);
		expect(report.missing).toEqual([]);
	});
});
