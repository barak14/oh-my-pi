/**
 * Expand a recipe body using the OMP Handlebars renderer.
 *
 * Pre-validates the body for unknown simple-identifier placeholders
 * (e.g. `{{foo}}`) and rejects them with a structured `ExpanderError`.
 * Helper invocations (`{{#if ...}}`, `{{#list ...}}`, etc.) are passed
 * through to Handlebars unchanged.
 *
 * Defaults from `recipe.parameters[].default` are filled in when the
 * caller omits them.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import type { AgentRecipe } from "./types";

export class ExpanderError extends Error {
	readonly unknownPlaceholders: string[];
	constructor(message: string, unknownPlaceholders: string[]) {
		super(message);
		this.name = "ExpanderError";
		this.unknownPlaceholders = unknownPlaceholders;
	}
}

const HBS_KEYWORDS = new Set(["else", "this"]);
const SIMPLE_PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

/** Apply parameter defaults to the provided args. Provided values win. */
export function applyDefaults(recipe: AgentRecipe, args: Record<string, string>): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const param of recipe.parameters) {
		if (param.default !== undefined) merged[param.name] = param.default;
	}
	for (const [key, value] of Object.entries(args)) {
		merged[key] = value;
	}
	return merged;
}

/**
 * Expand a recipe body. Throws `ExpanderError` when the body references
 * a simple identifier that is neither a declared parameter nor an
 * explicitly provided arg.
 */
export function expandRecipeBody(recipe: AgentRecipe, args: Record<string, string>): string {
	const merged = applyDefaults(recipe, args);
	const allowed = new Set([...recipe.parameters.map(p => p.name), ...Object.keys(merged)]);

	const unknown: string[] = [];
	const seen = new Set<string>();
	SIMPLE_PLACEHOLDER_RE.lastIndex = 0;
	for (const match of recipe.body.matchAll(SIMPLE_PLACEHOLDER_RE)) {
		const id = match[1];
		if (HBS_KEYWORDS.has(id)) continue;
		if (allowed.has(id)) continue;
		if (seen.has(id)) continue;
		seen.add(id);
		unknown.push(id);
	}

	if (unknown.length > 0) {
		throw new ExpanderError(
			`Recipe \`${recipe.name}\` body references unknown placeholder(s): ${unknown.join(", ")}`,
			unknown,
		);
	}

	return prompt.render(recipe.body, merged);
}
