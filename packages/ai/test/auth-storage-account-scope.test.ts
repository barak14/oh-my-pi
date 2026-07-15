import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";

const PROVIDER = "unit-account-scope";

function oauthCredential(suffix: string) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `acc-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

/** Mock the OAuth mint so each credential resolves to its own access token. */
function mockMint(onAccess?: (access: string) => void): void {
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
		const credential = credentials[provider];
		if (!credential) return null;
		onAccess?.(credential.access);
		return { newCredentials: credential, apiKey: credential.access };
	});
}

describe("AuthStorage account isolation (accountScopeResolver)", () => {
	let tempDir = "";
	let store: AuthCredentialStore | null = null;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-account-scope-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		store?.close();
		store = null;
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	function newStorage(accountScopeResolver?: (provider: string) => string | undefined): AuthStorage {
		if (!store) throw new Error("test setup failed");
		return new AuthStorage(store, accountScopeResolver ? { accountScopeResolver } : {});
	}

	test("without a pin, the pool round-robins across both accounts", async () => {
		mockMint();
		const storage = newStorage();
		await storage.set(PROVIDER, [oauthCredential("team"), oauthCredential("personal")]);

		// Sessionless resolution advances the round-robin cursor, so two calls
		// visit both accounts — this is the default pooling the pin overrides.
		const seen = [await storage.getApiKey(PROVIDER), await storage.getApiKey(PROVIDER)].sort();
		expect(seen).toEqual(["access-personal", "access-team"]);
	});

	test("a pin restricts every session to the pinned account, never a sibling", async () => {
		mockMint();
		const storage = newStorage(() => "team@example.com");
		await storage.set(PROVIDER, [oauthCredential("team"), oauthCredential("personal")]);

		// Session stickiness hashes session ids across accounts; the pin must
		// override that so no session id can land on the personal account.
		for (const sid of ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]) {
			expect(await storage.getApiKey(PROVIDER, sid)).toBe("access-team");
		}
		// Round-robin (sessionless) also stays pinned instead of alternating.
		expect(await storage.getApiKey(PROVIDER)).toBe("access-team");
		expect(await storage.getApiKey(PROVIDER)).toBe("access-team");
	});

	test("a pin matches by accountId as well as email", async () => {
		mockMint();
		const storage = newStorage(() => "acc-team");
		await storage.set(PROVIDER, [oauthCredential("team"), oauthCredential("personal")]);
		expect(await storage.getApiKey(PROVIDER, "s1")).toBe("access-team");
	});

	test("a pin's email match is case-insensitive", async () => {
		mockMint();
		const storage = newStorage(() => "TEAM@Example.com");
		await storage.set(PROVIDER, [oauthCredential("team"), oauthCredential("personal")]);
		expect(await storage.getApiKey(PROVIDER, "s1")).toBe("access-team");
	});

	test("getOAuthAccountIdentity reports the pinned account, not the session hash", async () => {
		mockMint();
		const storage = newStorage(() => "team@example.com");
		await storage.set(PROVIDER, [oauthCredential("team"), oauthCredential("personal")]);
		// Metadata attribution (e.g. Anthropic account_uuid) must name the pinned
		// account so traffic is never misattributed to the excluded one.
		for (const sid of ["s1", "s2", "s3", "s4"]) {
			expect(storage.getOAuthAccountIdentity(PROVIDER, sid)?.email).toBe("team@example.com");
		}
	});

	test("hard-fails when the pinned account is not logged in, without falling back", async () => {
		mockMint();
		const storage = newStorage(() => "ghost@example.com");
		await storage.set(PROVIDER, [oauthCredential("team"), oauthCredential("personal")]);
		// No stored account matches the pin: refuse rather than spend a sibling's quota.
		await expect(storage.getApiKey(PROVIDER, "s1")).rejects.toThrow(/pinned to account "ghost@example.com"/);
	});

	test("an active pin refuses to fall back to a stored API key credential", async () => {
		mockMint();
		const storage = newStorage(() => "ghost@example.com");
		await storage.set(PROVIDER, [oauthCredential("team"), { type: "api_key" as const, key: "sk-fallback" }]);
		// The API-key fallback must not rescue an unsatisfiable pin.
		await expect(storage.getApiKey(PROVIDER, "s1")).rejects.toThrow(/Refusing to fall back/);
	});

	test("when the pinned account fails to mint, it does not rotate to a sibling", async () => {
		const seen: string[] = [];
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			if (!credential) return null;
			seen.push(credential.access);
			if (credential.access === "access-team") throw new Error("invalid_grant");
			return { newCredentials: credential, apiKey: credential.access };
		});
		const storage = newStorage(() => "team@example.com");
		await storage.set(PROVIDER, [oauthCredential("team"), oauthCredential("personal")]);

		// The pinned account fails; a sibling would mint fine — but isolation
		// means we fail loudly instead of quietly spending the personal account.
		await expect(storage.getApiKey(PROVIDER, "s1")).rejects.toThrow();
		expect(seen).not.toContain("access-personal");
	});
});
