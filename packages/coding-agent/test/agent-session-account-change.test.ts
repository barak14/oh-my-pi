import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { AccountChangeEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("AgentSession account_change emission", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-account-change-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (session) await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	function createSession(turns: number) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const modelRegistry = new ModelRegistry(authStorage);
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: createMockModel({ responses: Array.from({ length: turns }, () => ({ content: ["Done"] })) }).stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
	}

	function accountChanges(): AccountChangeEntry[] {
		return session.sessionManager.getEntries().filter((e): e is AccountChangeEntry => e.type === "account_change");
	}

	it("records the resolved account at turn start and dedupes an unchanged next turn", async () => {
		createSession(2);
		vi.spyOn(authStorage, "getOAuthAccountIdentity").mockReturnValue({
			accountId: "acct-1",
			email: "alice@example.com",
		});

		await session.prompt("first");
		await session.waitForIdle();
		const entries = accountChanges();
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			type: "account_change",
			provider: "anthropic",
			accountId: "acct-1",
			email: "alice@example.com",
		});

		// Same resolved account on the next turn must not append a duplicate entry.
		await session.prompt("second");
		await session.waitForIdle();
		expect(accountChanges()).toHaveLength(1);
	});

	it("appends a fresh entry when the account rotates and omits the label when unknown", async () => {
		createSession(2);
		const spy = vi.spyOn(authStorage, "getOAuthAccountIdentity").mockReturnValue({
			accountId: "acct-1",
			email: "alice@example.com",
		});
		await session.prompt("first");
		await session.waitForIdle();

		spy.mockReturnValue({ accountId: "acct-2" });
		await session.prompt("second");
		await session.waitForIdle();

		const entries = accountChanges();
		expect(entries).toHaveLength(2);
		expect(entries[1]).toMatchObject({ provider: "anthropic", accountId: "acct-2" });
		expect(entries[1].email).toBeUndefined();
	});

	it("writes no entry when no OAuth account resolves (API-key / unresolved)", async () => {
		createSession(1);
		vi.spyOn(authStorage, "getOAuthAccountIdentity").mockReturnValue(undefined);
		await session.prompt("first");
		await session.waitForIdle();
		expect(accountChanges()).toHaveLength(0);
	});
});
