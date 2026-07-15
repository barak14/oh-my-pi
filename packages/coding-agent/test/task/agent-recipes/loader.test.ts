import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { discoverAgentRecipes } from "../../../src/task/agent-recipes/loader";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

interface Layout {
	user?: Record<string, string>;
	project?: Record<string, string>;
}

async function buildLayout(layout: Layout): Promise<{ cwd: string; userDirs: string[]; projectDirs: string[] }> {
	const root = await makeTempDir("agent-recipes-loader-");
	const userDir = path.join(root, "userhome", ".omp", "agent", "recipes");
	const projectDir = path.join(root, "project", ".omp", "recipes");
	await fs.mkdir(userDir, { recursive: true });
	await fs.mkdir(projectDir, { recursive: true });

	for (const [name, content] of Object.entries(layout.user ?? {})) {
		await Bun.write(path.join(userDir, name), content);
	}
	for (const [name, content] of Object.entries(layout.project ?? {})) {
		await Bun.write(path.join(projectDir, name), content);
	}

	return {
		cwd: path.join(root, "project"),
		userDirs: [userDir],
		projectDirs: [projectDir],
	};
}

const VALID = (name: string, agent = "explore") =>
	["---", `name: ${name}`, "description: a test recipe", `agent: ${agent}`, "---", `Body for ${name}.`, ""].join("\n");

describe("discoverAgentRecipes", () => {
	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
	});

	it("returns no recipes when both directories are empty", async () => {
		const { cwd, userDirs, projectDirs } = await buildLayout({});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		expect(result).toEqual([]);
	});

	it("loads user-only recipes when no project recipes exist", async () => {
		const { cwd, userDirs, projectDirs } = await buildLayout({
			user: { "foo.md": VALID("foo") },
		});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		expect(result.map(r => r.name)).toEqual(["foo"]);
		expect(result[0].source).toBe("user");
	});

	it("loads project-only recipes when no user recipes exist", async () => {
		const { cwd, userDirs, projectDirs } = await buildLayout({
			project: { "bar.md": VALID("bar") },
		});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		expect(result.map(r => r.name)).toEqual(["bar"]);
		expect(result[0].source).toBe("project");
	});

	it("merges recipes from both user and project directories", async () => {
		const { cwd, userDirs, projectDirs } = await buildLayout({
			user: { "alpha.md": VALID("alpha") },
			project: { "beta.md": VALID("beta") },
		});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		const names = result.map(r => r.name).sort();
		expect(names).toEqual(["alpha", "beta"]);
	});

	it("project recipe overrides user recipe on name collision", async () => {
		const { cwd, userDirs, projectDirs } = await buildLayout({
			user: { "shared.md": VALID("shared", "explore") },
			project: { "shared.md": VALID("shared", "task") },
		});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		expect(result).toHaveLength(1);
		expect(result[0].source).toBe("project");
		expect(result[0].agent).toBe("task");
	});

	it("skips files with malformed frontmatter and continues loading siblings", async () => {
		const malformed = ["---", "name: broken", "description: hi", "---", "body"].join("\n"); // missing agent
		const { cwd, userDirs, projectDirs } = await buildLayout({
			user: { "broken.md": malformed, "ok.md": VALID("ok") },
		});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		expect(result.map(r => r.name)).toEqual(["ok"]);
	});

	it("loads a recipe with missing description (warning, not error)", async () => {
		const noDesc = ["---", "name: nd", "agent: explore", "---", "body"].join("\n");
		const { cwd, userDirs, projectDirs } = await buildLayout({
			user: { "no-desc.md": noDesc },
		});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		expect(result.map(r => r.name)).toEqual(["nd"]);
		expect(result[0].description).toBe("");
	});

	it("ignores non-markdown files in the recipe directory", async () => {
		const { cwd, userDirs, projectDirs } = await buildLayout({
			user: { "foo.md": VALID("foo"), "README.txt": "ignore", "notes.json": "{}" },
		});
		const result = await discoverAgentRecipes({ cwd, userDirs, projectDirs });
		expect(result.map(r => r.name)).toEqual(["foo"]);
	});
});
