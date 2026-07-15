/**
 * Recipe runner — orchestrates the per-step agent dispatch.
 *
 * The entire expanded body is dispatched as a single `TaskParams` payload
 * to the recipe's named agent. Multi-step splitting is intentionally
 * deferred until the body shape proves it valuable.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { TaskItem, TaskParams } from "../types";
import { ExpanderError, expandRecipeBody } from "./expander";
import { getAgentRecipe } from "./loader";
import type { AgentRecipe, RecipeInvocation, RecipeRunResult } from "./types";
import { validateInvocation } from "./validator";

/**
 * Minimal structural shape of the `task` tool needed for recipe
 * dispatch. Defined here (rather than importing `TaskTool`) so the
 * runner module has no runtime dependency on the `task` tool
 * implementation, and so tests can supply a fake.
 */
export interface RecipeAgentDispatcher {
	execute(
		toolCallId: string,
		params: TaskParams,
	): Promise<{ content: ReadonlyArray<{ type: string; text?: string }> }>;
}

export interface RunAgentRecipeOptions {
	cwd: string;
	invocation: RecipeInvocation;
	recipes: AgentRecipe[];
	dispatcher: RecipeAgentDispatcher;
	toolCallId: string;
}

/**
 * Parse a recipe-tool op string into `{ name, args }`.
 *
 * `op` shape: `<name> [key=value]*`. Args after the name are split on
 * whitespace and each token is split on the first `=`. Tokens without
 * `=` are ignored (the bash dispatch path will reject the op anyway).
 */
export function parseRecipeInvocation(op: string): RecipeInvocation {
	const trimmed = op.trim();
	if (!trimmed) return { name: "", args: {} };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
	const name = match?.[1] ?? "";
	const tail = match?.[2] ?? "";
	const args: Record<string, string> = {};
	if (tail) {
		for (const token of tail.split(/\s+/)) {
			const eq = token.indexOf("=");
			if (eq <= 0) continue;
			const key = token.slice(0, eq);
			const value = token.slice(eq + 1);
			args[key] = value;
		}
	}
	return { name, args };
}

/**
 * Hardcoded set of supported preconditions.
 *
 * Unsupported identifiers log a warning and pass.
 */
const SUPPORTED_PRECONDITIONS: Record<string, (cwd: string) => Promise<boolean>> = {
	workspace_has_aosp_layout: async cwd => {
		// AOSP repositories carry a `.repo/` directory at the root and a
		// top-level `build/soong/` dir. Either signal is sufficient.
		const hasRepo = await fs
			.stat(path.join(cwd, ".repo"))
			.then(s => s.isDirectory())
			.catch(err => {
				if (isEnoent(err)) return false;
				throw err;
			});
		if (hasRepo) return true;
		return await fs
			.stat(path.join(cwd, "build", "soong"))
			.then(s => s.isDirectory())
			.catch(err => {
				if (isEnoent(err)) return false;
				throw err;
			});
	},
	workspace_has_gradle: async cwd => {
		for (const candidate of ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"]) {
			const ok = await fs
				.stat(path.join(cwd, candidate))
				.then(s => s.isFile())
				.catch(err => {
					if (isEnoent(err)) return false;
					throw err;
				});
			if (ok) return true;
		}
		return false;
	},
	workspace_has_compdb: async cwd => {
		return await fs
			.stat(path.join(cwd, "compile_commands.json"))
			.then(s => s.isFile())
			.catch(err => {
				if (isEnoent(err)) return false;
				throw err;
			});
	},
};

interface PreconditionResult {
	error: string | null;
}

async function checkPreconditions(recipe: AgentRecipe, cwd: string): Promise<PreconditionResult> {
	for (const id of recipe.requires) {
		const probe = SUPPORTED_PRECONDITIONS[id];
		if (!probe) {
			logger.warn("Agent recipe references unsupported precondition; passing", {
				recipe: recipe.name,
				precondition: id,
				file: recipe.file,
			});
			continue;
		}
		const ok = await probe(cwd);
		if (!ok) {
			return {
				error: `precondition \`${id}\` not satisfied for recipe \`${recipe.name}\``,
			};
		}
	}
	return { error: null };
}

function buildTaskParams(recipe: AgentRecipe, expanded: string): TaskParams {
	const item: TaskItem = {
		name: "Recipe",
		task: expanded,
	};
	return { agent: recipe.agent, tasks: [item] };
}

/**
 * Resolve, validate, expand, and dispatch a recipe invocation.
 *
 * Returns `RecipeRunResult` with `error` set on any failure (unknown
 * recipe, missing required arg, precondition fail, expansion error).
 * Successful runs include the dispatched agent's buffered text in
 * `output` and a single-step breakdown.
 */
export async function runAgentRecipe(opts: RunAgentRecipeOptions): Promise<RecipeRunResult> {
	const { cwd, invocation, recipes, dispatcher, toolCallId } = opts;
	const recipe = getAgentRecipe(recipes, invocation.name);
	if (!recipe) {
		return {
			recipe: invocation.name,
			args: invocation.args,
			output: "",
			steps: [],
			error: `unknown agent recipe \`${invocation.name}\``,
		};
	}

	const report = validateInvocation(recipe, invocation);
	if (!report.valid) {
		return {
			recipe: recipe.name,
			args: invocation.args,
			output: "",
			steps: [],
			error: `recipe \`${recipe.name}\` missing required parameter(s): ${report.missing.join(", ")}`,
		};
	}
	if (report.unknown.length > 0) {
		logger.warn("Agent recipe invocation passed unknown args", {
			recipe: recipe.name,
			unknown: report.unknown,
		});
	}

	const pre = await checkPreconditions(recipe, cwd);
	if (pre.error) {
		return {
			recipe: recipe.name,
			args: invocation.args,
			output: "",
			steps: [],
			error: pre.error,
		};
	}

	let expanded: string;
	try {
		expanded = expandRecipeBody(recipe, invocation.args);
	} catch (error) {
		const message =
			error instanceof ExpanderError
				? error.message
				: `failed to expand recipe \`${recipe.name}\`: ${(error as Error).message}`;
		return {
			recipe: recipe.name,
			args: invocation.args,
			output: "",
			steps: [],
			error: message,
		};
	}

	const params = buildTaskParams(recipe, expanded);
	const dispatchResult = await dispatcher.execute(toolCallId, params);
	const output = dispatchResult.content.find(part => part.type === "text")?.text ?? "";

	return {
		recipe: recipe.name,
		args: invocation.args,
		output,
		steps: [{ stepIndex: 0, agent: recipe.agent, output }],
		error: null,
	};
}
