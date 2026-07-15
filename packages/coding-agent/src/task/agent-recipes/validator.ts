/**
 * Validates a recipe invocation against its declared parameters.
 *
 * Rules:
 *   - Missing required parameters (no arg, no default) → invalid.
 *   - Unknown args (not in `parameters`) → still valid, surfaced as
 *     `unknown` so callers can warn.
 *   - Parameter name lookup is case-sensitive.
 */
import type { AgentRecipe, RecipeInvocation } from "./types";

export interface ValidationReport {
	valid: boolean;
	missing: string[];
	unknown: string[];
}

export function validateInvocation(recipe: AgentRecipe, invocation: RecipeInvocation): ValidationReport {
	const declared = new Set(recipe.parameters.map(p => p.name));
	const provided = new Set(Object.keys(invocation.args));

	const missing: string[] = [];
	for (const param of recipe.parameters) {
		if (!param.required) continue;
		if (provided.has(param.name)) continue;
		if (param.default !== undefined) continue;
		missing.push(param.name);
	}

	const unknown: string[] = [];
	for (const key of provided) {
		if (!declared.has(key)) unknown.push(key);
	}

	return { valid: missing.length === 0, missing, unknown };
}
