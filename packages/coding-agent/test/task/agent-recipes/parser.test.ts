import { describe, expect, it } from "bun:test";
import { parseRecipeFile } from "../../../src/task/agent-recipes/parser";
import type { RecipeDiagnostic } from "../../../src/task/agent-recipes/types";

function parseWithDiagnostics(filePath: string, content: string, source: "user" | "project" = "user") {
	const diagnostics: RecipeDiagnostic[] = [];
	const recipe = parseRecipeFile(filePath, content, source, {
		onDiagnostic: diag => {
			diagnostics.push(diag);
		},
	});
	return { recipe, diagnostics };
}

describe("parseRecipeFile", () => {
	it("parses a fully-populated recipe", () => {
		const content = [
			"---",
			"name: aosp-debug-service",
			"description: Diagnose a stuck Android system service end-to-end",
			"agent: explore",
			"requires:",
			"  - workspace_has_aosp_layout",
			"parameters:",
			"  service:",
			"    description: Service name (e.g. mediaserver)",
			"    required: true",
			"---",
			"Body for {{service}}.",
			"",
		].join("\n");
		const { recipe, diagnostics } = parseWithDiagnostics("/fake/aosp.md", content);
		expect(diagnostics).toEqual([]);
		expect(recipe).not.toBeNull();
		expect(recipe?.name).toBe("aosp-debug-service");
		expect(recipe?.description).toContain("Diagnose");
		expect(recipe?.agent).toBe("explore");
		expect(recipe?.requires).toEqual(["workspace_has_aosp_layout"]);
		expect(recipe?.parameters).toEqual([
			{ name: "service", description: "Service name (e.g. mediaserver)", required: true },
		]);
		expect(recipe?.body).toContain("{{service}}");
	});

	it("returns null when name is missing", () => {
		const content = ["---", "description: hi", "agent: explore", "---", "body"].join("\n");
		const { recipe, diagnostics } = parseWithDiagnostics("/fake/no-name.md", content);
		expect(recipe).toBeNull();
		expect(diagnostics.some(d => d.severity === "error" && d.message.includes("`name`"))).toBe(true);
	});

	it("returns null when agent field is missing", () => {
		const content = ["---", "name: foo", "description: hi", "---", "body"].join("\n");
		const { recipe, diagnostics } = parseWithDiagnostics("/fake/no-agent.md", content);
		expect(recipe).toBeNull();
		expect(diagnostics.some(d => d.severity === "error" && d.message.includes("`agent`"))).toBe(true);
	});

	it("warns but still returns a recipe when description is missing", () => {
		const content = ["---", "name: foo", "agent: task", "---", "body"].join("\n");
		const { recipe, diagnostics } = parseWithDiagnostics("/fake/no-desc.md", content);
		expect(recipe).not.toBeNull();
		expect(recipe?.description).toBe("");
		expect(diagnostics.some(d => d.severity === "warning")).toBe(true);
	});

	it("rejects parameters declared as something other than an object map", () => {
		const content = [
			"---",
			"name: foo",
			"description: x",
			"agent: task",
			"parameters:",
			"  - service",
			"---",
			"body",
		].join("\n");
		const { recipe, diagnostics } = parseWithDiagnostics("/fake/bad-params.md", content);
		expect(recipe).toBeNull();
		expect(diagnostics.some(d => d.message.includes("parameters"))).toBe(true);
	});

	it("treats parameters with defaults as not-required-when-omitted", () => {
		const content = [
			"---",
			"name: foo",
			"description: x",
			"agent: task",
			"parameters:",
			"  flag:",
			"    description: a flag",
			"    default: yes",
			"---",
			"body",
		].join("\n");
		const { recipe } = parseWithDiagnostics("/fake/with-default.md", content);
		expect(recipe?.parameters).toEqual([{ name: "flag", description: "a flag", required: false, default: "yes" }]);
	});

	it("preserves Handlebars placeholders in the body verbatim", () => {
		const content = [
			"---",
			"name: foo",
			"description: x",
			"agent: task",
			"parameters:",
			"  target: {}",
			"---",
			"Run lsp build_graph(target: '{{target}}').",
			"",
			"{{#if target}}go{{/if}}",
		].join("\n");
		const { recipe } = parseWithDiagnostics("/fake/hbs.md", content);
		expect(recipe?.body).toContain("{{target}}");
		expect(recipe?.body).toContain("{{#if target}}");
	});
});
