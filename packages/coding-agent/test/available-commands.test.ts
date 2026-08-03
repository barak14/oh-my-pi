import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	AvailableSlashCommandsCache,
	buildAvailableSlashCommands,
} from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";

describe("buildAvailableSlashCommands", () => {
	test("returns RPC-safe command metadata with stable sources", async () => {
		const fileCommands = [{ name: "notes", description: "Open notes", content: "body", source: "test" }];
		const mcpPrompt = {
			path: "mcp:server/prompt",
			resolvedPath: "mcp:server/prompt",
			source: "project",
			command: { name: "server:prompt", description: "MCP prompt" },
		};
		const session = {
			extensionRunner: {
				getRegisteredCommands: () => [{ name: "ext:hello", description: "Extension hello" }],
			},
			customCommands: [
				mcpPrompt,
				{
					path: "custom.ts",
					resolvedPath: "custom.ts",
					source: "project",
					command: { name: "custom:hello", description: "Custom hello" },
				},
			],
			mcpPromptCommands: [mcpPrompt],
			skills: [{ name: "reviewer", description: "Review code", filePath: "/tmp/reviewer/SKILL.md" }],
			skillsSettings: { enableSkillCommands: true },
			sessionManager: { getCwd: () => process.cwd() },
			setSlashCommands(commands: typeof fileCommands) {
				expect(commands).toEqual(fileCommands);
			},
		};

		const commands = await buildAvailableSlashCommands(session as never, async () => fileCommands);
		const byName = Object.fromEntries(commands.map(command => [command.name, command]));

		expect(byName.usage.subcommands).toContainEqual({
			name: "show",
			description: "Show provider usage and limits",
		});
		expect(byName.usage.subcommands).toContainEqual({
			name: "reset",
			description: "Spend a saved Codex rate-limit reset",
			usage: "[account|active]",
		});
		expect(byName["reset-usage"]).toBeUndefined();

		expect(byName.fast.description).toBe("Toggle fast mode");
		expect(byName["extended-context"].description).toBe("Toggle extended context");
		expect(byName["ext:hello"].description).toBe("Extension hello");
		expect(byName["custom:hello"].description).toBe("Custom hello");
		expect(byName["server:prompt"].description).toBe("MCP prompt");
		expect(byName.notes.description).toBe("Open notes");
		expect(byName["skill:reviewer"].description).toBe("Review code");

		expect(byName.model.source).toBe("builtin");
		expect(byName["skill:reviewer"].source).toBe("skill");
		expect(byName["ext:hello"].source).toBe("extension");
		expect(byName["server:prompt"].source).toBe("mcp_prompt");
		expect(byName["custom:hello"].source).toBe("custom");
		expect(byName.notes.source).toBe("file");
	});

	test("loads file commands into the session before advertising them", async () => {
		const fileCommands = [{ name: "notes", description: "Open notes", content: "body", source: "test" }];
		let loadedCommands: typeof fileCommands | undefined;

		const commands = await buildAvailableSlashCommands(
			{
				customCommands: [],
				skills: [],
				sessionManager: { getCwd: () => process.cwd() },
				setSlashCommands(commands: typeof fileCommands) {
					loadedCommands = commands;
				},
			} as never,
			async () => fileCommands,
		);

		expect(loadedCommands).toEqual(fileCommands);
		expect(commands.find(command => command.name === "notes")?.source).toBe("file");
	});

	test("classifies MCP prompts by path and bundled custom commands as custom", async () => {
		const commands = await buildAvailableSlashCommands(
			{
				customCommands: [
					{
						path: "mcp:server/prompt",
						resolvedPath: "mcp:server/prompt",
						source: "project",
						command: { name: "server:prompt", description: "MCP prompt" },
					},
					{
						path: "green.md",
						resolvedPath: "green.md",
						source: "bundled",
						command: { name: "green", description: "Bundled custom command" },
					},
				],
				skills: [],
				sessionManager: { getCwd: () => process.cwd() },
				setSlashCommands() {},
			} as never,
			async () => [],
		);

		const byName = Object.fromEntries(commands.map(command => [command.name, command]));
		expect(byName["server:prompt"].source).toBe("mcp_prompt");
		expect(byName.green.source).toBe("custom");
	});

	test("keeps legacy custom command fixtures without a path classified as custom", async () => {
		const commands = await buildAvailableSlashCommands(
			{
				customCommands: [{ command: { name: "legacy", description: "Legacy fixture" } }],
				skills: [],
				sessionManager: { getCwd: () => process.cwd() },
				setSlashCommands() {},
			} as never,
			async () => [],
		);

		expect(commands.find(command => command.name === "legacy")?.source).toBe("custom");
	});
});

describe("AvailableSlashCommandsCache", () => {
	afterEach(() => {
		spyOn(Date, "now").mockRestore();
	});

	/**
	 * The loader stands in for the workspace scan `buildAvailableSlashCommands`
	 * performs once per build, so counting its calls counts rebuilds.
	 */
	const makeCache = (cwd: () => string = () => "/repo") => {
		let loads = 0;
		const cache = new AvailableSlashCommandsCache(
			{
				customCommands: [],
				skills: [],
				sessionManager: { getCwd: cwd },
				setSlashCommands() {},
			} as never,
			async () => {
				loads++;
				return [];
			},
		);
		return { cache, loads: () => loads };
	};

	test("serves repeat requests from one build", async () => {
		const { cache, loads } = makeCache();

		const first = await cache.get();
		for (let i = 0; i < 50; i++) expect(await cache.get()).toBe(first);

		expect(loads()).toBe(1);
	});

	test("collapses concurrent requests onto a single in-flight build", async () => {
		const { cache, loads } = makeCache();

		const results = await Promise.all(Array.from({ length: 50 }, () => cache.get()));

		expect(loads()).toBe(1);
		for (const result of results) expect(result).toBe(results[0]);
	});

	test("rebuilds after invalidate", async () => {
		const { cache, loads } = makeCache();

		const before = await cache.get();
		cache.invalidate();
		const after = await cache.get();

		expect(loads()).toBe(2);
		expect(after).not.toBe(before);
	});

	test("never publishes a build that was invalidated while in flight", async () => {
		const { cache, loads } = makeCache();

		const stale = cache.get();
		cache.invalidate();
		await stale;

		// The in-flight build settled after the invalidation, so it must not have
		// become the cached entry — the next read rebuilds instead of serving it.
		const rebuilt = await cache.get();
		expect(loads()).toBe(2);
		// ...and that rebuild is the one that gets cached.
		expect(await cache.get()).toBe(rebuilt);
		expect(loads()).toBe(2);
	});

	test("rebuilds when the session cwd changes", async () => {
		let cwd = "/repo";
		const { cache, loads } = makeCache(() => cwd);

		await cache.get();
		await cache.get();
		expect(loads()).toBe(1);

		cwd = "/other";
		await cache.get();
		expect(loads()).toBe(2);
	});

	test("re-scans on-disk command files once the refresh window elapses", async () => {
		const clock = spyOn(Date, "now");
		clock.mockReturnValue(10_000);
		const { cache, loads } = makeCache();

		await cache.get();
		clock.mockReturnValue(10_999);
		await cache.get();
		expect(loads()).toBe(1);

		clock.mockReturnValue(11_001);
		await cache.get();
		expect(loads()).toBe(2);
	});
});
