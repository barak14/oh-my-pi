import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { arkToWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { LSP_READONLY_ACTIONS } from "@oh-my-pi/pi-coding-agent/lsp/servers";
import { lspSchema } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { initTheme } from "@oh-my-pi/pi-coding-agent/modes/theme/theme";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeSyncWithRetries, Snowflake, TempDir } from "@oh-my-pi/pi-utils";

const settings = Settings.isolated();

function readOnlySession(cwd: string): ToolSession {
	return { cwd, settings, lspReadOnly: true } as ToolSession;
}

/**
 * Actions deliberately kept out of `LSP_READONLY_ACTIONS`: they mutate the
 * workspace, restart servers, spawn processes, or tunnel arbitrary LSP methods.
 */
const EXPECTED_WRITE_ACTIONS = ["code_actions", "graph", "reload", "rename", "rename_file", "request"].sort();

function schemaActions(): string[] {
	const wire = arkToWireSchema(lspSchema) as {
		properties: { action: { enum: string[] } };
	};
	return wire.properties.action.enum;
}

describe("LSP read-only action classification", () => {
	it("classifies every schema action, leaving only the known mutators write-tier", () => {
		const actions = schemaActions();
		expect(actions.length).toBeGreaterThan(EXPECTED_WRITE_ACTIONS.length);

		const writeTier = actions.filter(action => !LSP_READONLY_ACTIONS.has(action)).sort();
		// A new pure-read action that forgets `LSP_READONLY_ACTIONS` fails closed:
		// hard-blocked under `lspReadOnly`, and prompting in always-ask mode.
		expect(writeTier).toEqual(EXPECTED_WRITE_ACTIONS);
	});
	it("gives read-tier approval to derived analyses and write-tier to mutators", () => {
		const tool = new LspTool(readOnlySession(process.cwd()));
		for (const action of ["inspect", "how_used", "find_class", "changed_symbols", "protocol"]) {
			expect(tool.approval({ action })).toBe("read");
		}
		expect(tool.approval({ action: "rename" })).toBe("write");
	});

	it("runs a pure-read action in a read-only session and still blocks mutators", async () => {
		await initTheme();
		await using tempDir = await TempDir.create("@lsp-readonly-");
		const doc = `${tempDir.path()}/notes.md`;
		await Bun.write(doc, "# Notes\n\n```bash\necho readonly-ok\n```\n");

		const tool = new LspTool(readOnlySession(tempDir.path()));

		const allowed = await tool.execute("readonly-extract", {
			action: "extract_code_blocks",
			file: doc,
		});
		expect(allowed.details).toMatchObject({ action: "extract_code_blocks", success: true });
		expect(allowed.content[0]).toMatchObject({ text: expect.stringContaining("echo readonly-ok") });

		await expect(tool.execute("readonly-rename", { action: "rename", file: doc, new_name: "x" })).rejects.toThrow(
			/read-only session/,
		);
	});
});

/**
 * Plan-mode subagents are built with `restrictToolNames: true` and `enableLsp: true`
 * (`task/structured-subagent.ts`), and rely on `createAgentSession` deriving
 * `lspReadOnly = lspReadOnly ?? restrictToolNames`. That chain spans three files, so
 * assert it against a real session rather than the option bag handed to a mock.
 */
describe("plan-mode subagent LSP access", () => {
	const registryDir = path.join(os.tmpdir(), `omp-planmode-lsp-${Snowflake.next()}`);
	fs.mkdirSync(registryDir, { recursive: true });
	const disposers: Array<() => Promise<void> | void> = [];

	afterAll(async () => {
		for (const dispose of disposers) await dispose();
		removeSyncWithRetries(registryDir);
	});

	it("exposes lsp to a plan-mode-shaped session but rejects every mutating action", async () => {
		const authStorage = await AuthStorage.create(path.join(registryDir, "auth.db"));
		const { session } = await createAgentSession({
			cwd: registryDir,
			agentDir: registryDir,
			modelRegistry: new ModelRegistry(authStorage),
			sessionManager: SessionManager.inMemory(registryDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			skipPythonPreflight: true,
			// Exactly what `createPlanModeAgent` + `buildExecutorOptions` produce.
			toolNames: ["read", "grep", "glob", "web_search", "lsp", "ast_grep"],
			restrictToolNames: true,
			enableLsp: true,
		});
		disposers.push(() => session.dispose().catch(() => {}));
		disposers.push(() => authStorage.close());

		expect(session.getActiveToolNames()).toContain("lsp");

		const lsp = session.getToolByName("lsp");
		expect(lsp).toBeDefined();
		// `restrictToolNames` alone must make the derived session read-only.
		await expect(
			lsp?.execute("plan-rename", { action: "rename", file: "a.ts", line: 1, symbol: "a", new_name: "b" }),
		).rejects.toThrow(/read-only session/);
		await expect(lsp?.execute("plan-reload", { action: "reload", file: "*" })).rejects.toThrow(/read-only session/);

		// …while the investigation actions plan mode needs still run.
		const doc = path.join(registryDir, "plan.md");
		await Bun.write(doc, "# Plan\n\n## Decisions\n\nUse the read-only gate.\n");
		const section = await lsp?.execute("plan-fetch", { action: "fetch_section", file: doc, heading: "Decisions" });
		expect(section?.content[0]).toMatchObject({ text: expect.stringContaining("read-only gate") });
	});
});
