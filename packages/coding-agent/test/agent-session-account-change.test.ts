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

	/**
	 * The mock stream serves `provider: "mock"` while session state holds the
	 * anthropic model, so this harness reproduces the shape that mis-attributed
	 * real usage: turn-start records the session model's provider, the settled
	 * turn records the provider that actually answered.
	 */
	function accountChangesFor(provider: string): AccountChangeEntry[] {
		return accountChanges().filter(e => e.provider === provider);
	}

	it("records the resolved account at turn start and dedupes an unchanged next turn", async () => {
		createSession(2);
		vi.spyOn(authStorage, "getOAuthAccountIdentity").mockReturnValue({
			accountId: "acct-1",
			email: "alice@example.com",
		});

		await session.prompt("first");
		await session.waitForIdle();
		expect(accountChangesFor("anthropic")).toHaveLength(1);
		const entries = accountChangesFor("anthropic");
		expect(entries[0]).toMatchObject({
			type: "account_change",
			provider: "anthropic",
			accountId: "acct-1",
			email: "alice@example.com",
		});

		// Same resolved account on the next turn must not append a duplicate entry.
		await session.prompt("second");
		await session.waitForIdle();
		expect(accountChangesFor("anthropic")).toHaveLength(1);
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

		const entries = accountChangesFor("anthropic");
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

	// Regression: `agent_start` reads the session's model, which on a mid-run
	// provider switch is still the previous turn's. The provider that actually
	// served the turn must get an `account_change` of its own, or the stats
	// parser has no account for it (and previously borrowed another provider's,
	// surfacing as a phantom account under an email that never used it).
	it("records the provider that served the turn, not only the session model", async () => {
		createSession(2);
		vi.spyOn(authStorage, "getOAuthAccountIdentity").mockReturnValue({
			accountId: "acct-1",
			email: "alice@example.com",
		});

		await session.prompt("first");
		await session.waitForIdle();
		expect(accountChangesFor("mock")).toMatchObject([
			{ provider: "mock", accountId: "acct-1", email: "alice@example.com" },
		]);

		// Dedupe is per provider: a second turn on the same account adds nothing.
		await session.prompt("second");
		await session.waitForIdle();
		expect(accountChangesFor("mock")).toHaveLength(1);
		expect(accountChangesFor("anthropic")).toHaveLength(1);
	});
});
