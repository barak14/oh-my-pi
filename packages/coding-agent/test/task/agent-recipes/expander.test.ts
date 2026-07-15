import { describe, expect, it } from "bun:test";
import { ExpanderError, expandRecipeBody } from "../../../src/task/agent-recipes/expander";
import type { AgentRecipe, RecipeParameter } from "../../../src/task/agent-recipes/types";

function makeRecipe(body: string, parameters: RecipeParameter[] = []): AgentRecipe {
	return {
		name: "r",
		description: "d",
		parameters,
		agent: "explore",
		requires: [],
		body,
		source: "user",
		file: "/fake/r.md",
	};
}

describe("expandRecipeBody", () => {
	it("substitutes a single placeholder", () => {
		const recipe = makeRecipe("Run it for {{service}}.", [{ name: "service", required: true }]);
		expect(expandRecipeBody(recipe, { service: "mediaserver" })).toBe("Run it for mediaserver.");
	});

	it("substitutes multiple placeholders", () => {
		const recipe = makeRecipe("svc={{service}} depth={{depth}}", [
			{ name: "service", required: true },
			{ name: "depth", required: false },
		]);
		const result = expandRecipeBody(recipe, { service: "mediaserver", depth: "3" });
		expect(result).toBe("svc=mediaserver depth=3");
	});

	it("rejects an unknown placeholder with ExpanderError", () => {
		const recipe = makeRecipe("Hello {{stranger}}!", [{ name: "service", required: true }]);
		expect(() => expandRecipeBody(recipe, { service: "x" })).toThrow(ExpanderError);
		try {
			expandRecipeBody(recipe, { service: "x" });
		} catch (error) {
			expect(error).toBeInstanceOf(ExpanderError);
			expect((error as ExpanderError).unknownPlaceholders).toEqual(["stranger"]);
		}
	});

	it("uses the parameter default when an arg is not passed", () => {
		const recipe = makeRecipe("d={{depth}}", [{ name: "depth", required: false, default: "2" }]);
		expect(expandRecipeBody(recipe, {})).toBe("d=2");
	});

	it("supports built-in handlebars helpers (e.g. when)", () => {
		const recipe = makeRecipe("{{#when service '==' 'mediaserver'}}match{{else}}miss{{/when}}", [
			{ name: "service", required: true },
		]);
		expect(expandRecipeBody(recipe, { service: "mediaserver" })).toBe("match");
		expect(expandRecipeBody(recipe, { service: "audioflinger" })).toBe("miss");
	});

	it("expands an empty body to an empty string", () => {
		const recipe = makeRecipe("");
		expect(expandRecipeBody(recipe, {})).toBe("");
	});
});
