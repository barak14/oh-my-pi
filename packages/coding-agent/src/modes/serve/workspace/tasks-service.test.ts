import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { list, parseJustRecipes, parseMakeTargets } from "./tasks-service";

describe("parseMakeTargets", () => {
	it("collects targets and splits multi-target lines", () => {
		expect(parseMakeTargets("build:\n\tgcc\n\ninstall clean: build\n\trm\n")).toEqual(["build", "install", "clean"]);
	});

	it("skips recipes, variables, patterns, specials, and dedupes", () => {
		const makefile = [
			"CFLAGS := -O2", // variable assignment
			".PHONY: all", // special target (leading dot)
			"%.o: %.c", // pattern rule
			"$(OUT): src", // computed name
			"all: build", // real target
			"\techo indented: not-a-target", // recipe body (indented)
			"all: extra", // duplicate
		].join("\n");
		expect(parseMakeTargets(makefile)).toEqual(["all"]);
	});
});

describe("parseJustRecipes", () => {
	it("collects recipe names with params and dependencies", () => {
		expect(parseJustRecipes('build:\n\tcargo build\n\ntest target="x": build\n\tcargo test\n')).toEqual([
			"build",
			"test",
		]);
	});

	it("skips assignments, settings, aliases, comments, hidden, and quiet-prefixed recipes", () => {
		const justfile = [
			"# a comment",
			"set shell := ['bash']", // setting (:=)
			"export FOO := 'bar'", // assignment
			"alias b := build", // alias (:=)
			"_private:", // hidden recipe (leading underscore)
			"@quiet:", // quiet recipe (@ prefix stripped)
			"deploy env: build", // normal recipe
			"\techo body: not-a-recipe", // recipe body (indented)
		].join("\n");
		expect(parseJustRecipes(justfile)).toEqual(["quiet", "deploy"]);
	});
});

describe("list", () => {
	let root = "";
	let agentDir = "";

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tasks-root-"));
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tasks-agent-"));
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
		await fs.rm(agentDir, { recursive: true, force: true });
	});

	it("detects npm scripts with the npm package manager and build/test groups", async () => {
		await fs.writeFile(
			path.join(root, "package.json"),
			JSON.stringify({ scripts: { build: "tsc", test: "vitest", lint: "biome" } }),
		);
		const { tasks } = await list(root, agentDir);
		expect(tasks).toEqual([
			{
				label: "npm: build",
				type: "process",
				command: "npm",
				args: ["run", "build"],
				group: "build",
				source: "npm",
			},
			{ label: "npm: test", type: "process", command: "npm", args: ["run", "test"], group: "test", source: "npm" },
			{ label: "npm: lint", type: "process", command: "npm", args: ["run", "lint"], source: "npm" },
		]);
	});

	it("picks the package manager from the lockfile", async () => {
		await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
		await fs.writeFile(path.join(root, "pnpm-lock.yaml"), "");
		const { tasks } = await list(root, agentDir);
		expect(tasks).toEqual([
			{ label: "pnpm: dev", type: "process", command: "pnpm", args: ["run", "dev"], source: "npm" },
		]);
	});

	it("detects cargo subcommands when Cargo.toml is present", async () => {
		await fs.writeFile(path.join(root, "Cargo.toml"), "[package]\nname = 'demo'\n");
		const { tasks } = await list(root, agentDir);
		expect(tasks.map(task => task.label)).toEqual([
			"cargo build",
			"cargo test",
			"cargo check",
			"cargo run",
			"cargo clippy",
		]);
		expect(tasks[0]).toMatchObject({ command: "cargo", args: ["build"], group: "build", source: "cargo" });
	});

	it("lets user tasks override workspace and auto-detected tasks by label, keeping display order", async () => {
		await fs.writeFile(
			path.join(root, "package.json"),
			JSON.stringify({ scripts: { build: "tsc", test: "vitest" } }),
		);
		await fs.mkdir(path.join(root, ".vscode"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".vscode", "tasks.json"),
			JSON.stringify({
				tasks: [
					{ label: "npm: build", type: "shell", command: "make release" },
					{ label: "lint", type: "shell", command: "biome check" },
				],
			}),
		);
		await fs.writeFile(
			path.join(agentDir, "tasks.json"),
			JSON.stringify({ tasks: [{ label: "npm: build", type: "shell", command: "cargo build --release" }] }),
		);
		const { tasks } = await list(root, agentDir);
		// "npm: build" stays at the auto-detected position (index 0) but carries the user definition.
		expect(tasks.map(task => task.label)).toEqual(["npm: build", "npm: test", "lint"]);
		expect(tasks[0]).toEqual({
			label: "npm: build",
			type: "shell",
			command: "cargo build --release",
			source: "user",
		});
	});

	it("reads .omp/tasks.json as the project layer and then ignores .vscode/tasks.json", async () => {
		await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
		await fs.mkdir(path.join(root, ".vscode"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".vscode", "tasks.json"),
			JSON.stringify({ tasks: [{ label: "vscode only", type: "shell", command: "echo vscode" }] }),
		);
		await fs.mkdir(path.join(root, ".omp"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".omp", "tasks.json"),
			JSON.stringify({
				tasks: [
					{ label: "deploy", type: "shell", command: "echo deploy" },
					{ label: "npm: build", type: "shell", command: "make release" },
				],
			}),
		);
		const { tasks, errors } = await list(root, agentDir);
		expect(errors).toEqual([]);
		expect(tasks.map(task => task.label)).toEqual(["npm: build", "deploy"]);
		// The project definition overrides the auto-detected one by label…
		expect(tasks[0]).toEqual({ label: "npm: build", type: "shell", command: "make release", source: "project" });
		expect(tasks[1]?.source).toBe("project");
		// …and the vscode file contributes nothing once .omp/tasks.json exists.
		expect(tasks.some(task => task.label === "vscode only")).toBe(false);
	});

	it("keeps reading .vscode/tasks.json while no .omp/tasks.json exists", async () => {
		await fs.mkdir(path.join(root, ".vscode"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".vscode", "tasks.json"),
			JSON.stringify({ tasks: [{ label: "vscode only", type: "shell", command: "echo vscode" }] }),
		);
		const { tasks } = await list(root, agentDir);
		expect(tasks).toEqual([{ label: "vscode only", type: "shell", command: "echo vscode", source: "workspace" }]);
	});

	it("reports a malformed package.json as a non-fatal error", async () => {
		await fs.writeFile(path.join(root, "package.json"), "{ not json");
		const { tasks, errors } = await list(root, agentDir);
		expect(tasks).toEqual([]);
		expect(errors.some(message => message.startsWith("package.json:"))).toBe(true);
	});
});
