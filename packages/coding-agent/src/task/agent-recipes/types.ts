/**
 * Shared types for agent-workflow recipes.
 *
 * Agent recipes are parameterized agent invocations distinct from the
 * bash `recipe` tool's per-runner shell tasks. Each recipe lives in a
 * markdown file with YAML frontmatter (name, description, parameters,
 * agent, optional requires) and a Handlebars-templated body.
 */

/** A declared parameter on a recipe. */
export interface RecipeParameter {
	name: string;
	description?: string;
	required: boolean;
	default?: string;
}

/** A loaded agent recipe (frontmatter + body). */
export interface AgentRecipe {
	name: string;
	description: string;
	parameters: RecipeParameter[];
	/** The agent name to dispatch each step to (e.g. "explore", "task"). */
	agent: string;
	/** Optional precondition expressions; v1 supports simple identifiers like `workspace_has_aosp_layout`. */
	requires: string[];
	/** Handlebars-templated body; expanded against the parameter values. */
	body: string;
	/** Source: "user" or "project". Project recipes override user recipes on name collision. */
	source: "user" | "project";
	/** Absolute path to the .md file backing this recipe. */
	file: string;
}

/** Parsed invocation: name + key=value arguments. */
export interface RecipeInvocation {
	name: string;
	args: Record<string, string>;
}

/** Per-step record (v1 ships a single dispatched step). */
export interface RecipeStepResult {
	stepIndex: number;
	agent: string;
	output: string;
}

/** Result of running a recipe. */
export interface RecipeRunResult {
	recipe: string;
	args: Record<string, string>;
	/** Final composed text from the agent's response(s). */
	output: string;
	/** Per-step breakdown when the body has multiple distinct steps. */
	steps: RecipeStepResult[];
	error: string | null;
}

/** Structured loader/parser diagnostic. */
export interface RecipeDiagnostic {
	severity: "error" | "warning";
	file: string;
	line?: number;
	message: string;
}
