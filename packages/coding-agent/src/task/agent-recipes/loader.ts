/**
 * Filesystem discovery for agent recipes.
 *
 * Mirrors the precedence + dedup pattern from `task/discovery.ts`:
 *   - Project-level recipes (.omp/recipes, .claude/recipes, ...) override
 *     user-level recipes on name collision.
 *   - Within a level, sources are walked in the standard config priority
 *     order (.omp first).
 *
 * Defaults to `getConfigDirs("recipes", { project: false })` for user
 * directories and `findAllNearestProjectConfigDirs("recipes", cwd)` for
 * project directories, matching how `discoverAgents` operates. Tests
 * inject explicit `userDirs` / `projectDirs` to avoid touching the real
 * `~/.omp/`.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { findAllNearestProjectConfigDirs, getConfigDirs } from "../../config";
import { parseRecipeFile } from "./parser";
import type { AgentRecipe } from "./types";

export interface DiscoverAgentRecipesOptions {
	cwd: string;
	/** Override user-level recipe directories (testing). */
	userDirs?: string[];
	/** Override project-level recipe directories (testing). */
	projectDirs?: string[];
}

async function loadFromDir(dir: string, source: "user" | "project"): Promise<AgentRecipe[]> {
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
	const files = entries
		.filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name))
		.map(file => path.join(dir, file.name));

	const recipes: AgentRecipe[] = [];
	for (const filePath of files) {
		const file = Bun.file(filePath);
		let content: string;
		try {
			content = await file.text();
		} catch (error) {
			logger.warn("Failed to read agent-recipe file", { filePath, error });
			continue;
		}
		const recipe = parseRecipeFile(filePath, content, source);
		if (recipe) recipes.push(recipe);
	}
	return recipes;
}

/**
 * Discover agent recipes from user + project config directories.
 *
 * Project recipes override user recipes on `name` collision.
 */
export async function discoverAgentRecipes(opts: DiscoverAgentRecipesOptions): Promise<AgentRecipe[]> {
	const resolvedCwd = path.resolve(opts.cwd);
	const userDirs =
		opts.userDirs ?? getConfigDirs("recipes", { project: false }).map(entry => path.resolve(entry.path));
	const projectDirs =
		opts.projectDirs ??
		findAllNearestProjectConfigDirs("recipes", resolvedCwd).map(entry => path.resolve(entry.path));

	// Project before user so project overrides user on collision.
	const ordered: Array<{ dir: string; source: "user" | "project" }> = [
		...projectDirs.map(dir => ({ dir, source: "project" as const })),
		...userDirs.map(dir => ({ dir, source: "user" as const })),
	];

	const seen = new Set<string>();
	const result: AgentRecipe[] = [];
	for (const { dir, source } of ordered) {
		const loaded = await loadFromDir(dir, source);
		for (const recipe of loaded) {
			if (seen.has(recipe.name)) continue;
			seen.add(recipe.name);
			result.push(recipe);
		}
	}
	return result;
}

/** Look up a discovered recipe by name. */
export function getAgentRecipe(recipes: AgentRecipe[], name: string): AgentRecipe | undefined {
	return recipes.find(r => r.name === name);
}
