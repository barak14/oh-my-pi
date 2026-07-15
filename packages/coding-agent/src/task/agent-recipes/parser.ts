/**
 * Parser for agent-recipe markdown files.
 *
 * Validates YAML frontmatter shape (name, description, agent, optional
 * parameters, optional requires). Returns null on a malformed file and
 * emits a structured diagnostic via the optional sink so the loader can
 * decide whether to log + skip or surface the error elsewhere.
 */
import { logger, parseFrontmatter } from "@oh-my-pi/pi-utils";
import type { AgentRecipe, RecipeDiagnostic, RecipeParameter } from "./types";

interface ParseRecipeOptions {
	/** Optional sink for structured diagnostics. Defaults to logger.warn. */
	onDiagnostic?: (diag: RecipeDiagnostic) => void;
}

function emit(diag: RecipeDiagnostic, opts?: ParseRecipeOptions): void {
	if (opts?.onDiagnostic) {
		opts.onDiagnostic(diag);
		return;
	}
	logger.warn("Agent recipe diagnostic", { ...diag });
}

function parseParameters(raw: unknown, filePath: string, opts?: ParseRecipeOptions): RecipeParameter[] | null {
	if (raw === undefined || raw === null) return [];
	if (typeof raw !== "object" || Array.isArray(raw)) {
		emit(
			{
				severity: "error",
				file: filePath,
				message: "frontmatter `parameters` must be an object map keyed by parameter name",
			},
			opts,
		);
		return null;
	}
	const params: RecipeParameter[] = [];
	for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
			emit(
				{
					severity: "error",
					file: filePath,
					message: `parameter name \`${name}\` is not a valid identifier`,
				},
				opts,
			);
			return null;
		}
		if (value === null || value === undefined) {
			params.push({ name, required: false });
			continue;
		}
		if (typeof value !== "object" || Array.isArray(value)) {
			emit(
				{
					severity: "error",
					file: filePath,
					message: `parameter \`${name}\` must be an object (got ${Array.isArray(value) ? "array" : typeof value})`,
				},
				opts,
			);
			return null;
		}
		const spec = value as Record<string, unknown>;
		const description = typeof spec.description === "string" ? spec.description : undefined;
		const required = spec.required === true;
		const def = typeof spec.default === "string" ? spec.default : undefined;
		params.push({ name, description, required, default: def });
	}
	return params;
}

function parseRequires(raw: unknown): string[] {
	if (raw === undefined || raw === null) return [];
	if (typeof raw === "string") {
		return raw
			.split(",")
			.map(s => s.trim())
			.filter(Boolean);
	}
	if (Array.isArray(raw)) {
		return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
	}
	return [];
}

/**
 * Parse a recipe file's content into an `AgentRecipe`.
 * Returns null on malformed frontmatter; diagnostics surface via the
 * `onDiagnostic` sink (defaults to `logger.warn`).
 */
export function parseRecipeFile(
	filePath: string,
	content: string,
	source: "user" | "project",
	opts?: ParseRecipeOptions,
): AgentRecipe | null {
	let frontmatter: Record<string, unknown>;
	let body: string;
	try {
		const parsed = parseFrontmatter(content, { location: filePath, level: "warn" });
		frontmatter = parsed.frontmatter;
		body = parsed.body;
	} catch (error) {
		emit(
			{
				severity: "error",
				file: filePath,
				message: `failed to parse YAML frontmatter: ${(error as Error).message}`,
			},
			opts,
		);
		return null;
	}

	const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
	if (!name) {
		emit({ severity: "error", file: filePath, message: "frontmatter missing required `name` field" }, opts);
		return null;
	}

	const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
	if (!description) {
		emit(
			{
				severity: "warning",
				file: filePath,
				message: "frontmatter missing `description`; recipe will load with an empty description",
			},
			opts,
		);
	}

	const agent = typeof frontmatter.agent === "string" ? frontmatter.agent.trim() : "";
	if (!agent) {
		emit(
			{
				severity: "error",
				file: filePath,
				message: "frontmatter missing required `agent` field",
			},
			opts,
		);
		return null;
	}

	const parameters = parseParameters(frontmatter.parameters, filePath, opts);
	if (parameters === null) return null;

	const requires = parseRequires(frontmatter.requires);

	return {
		name,
		description,
		parameters,
		agent,
		requires,
		body,
		source,
		file: filePath,
	};
}
