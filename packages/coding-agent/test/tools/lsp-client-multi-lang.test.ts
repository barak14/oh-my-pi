import { describe, expect, it } from "bun:test";
import { getClientByLanguages, selectClientsByLanguages } from "@oh-my-pi/pi-coding-agent/lsp/client";
import type { LspClient } from "@oh-my-pi/pi-coding-agent/lsp/types";

function fakeClient(name: string, fileTypes: readonly string[]): LspClient {
	return {
		name,
		config: { fileTypes: [...fileTypes] },
	} as unknown as LspClient;
}

describe("getClientByLanguages", () => {
	it("returns an empty array when no client is registered", () => {
		// No real clients are spawned in the unit-test environment.
		expect(getClientByLanguages(["cpp", "kotlin", "java"])).toEqual([]);
	});

	it("returns an empty array for empty input", () => {
		expect(getClientByLanguages([])).toEqual([]);
	});
});

describe("selectClientsByLanguages (dedupe contract)", () => {
	it("returns empty when no clients match", () => {
		const clangd = fakeClient("clangd", [".cpp", ".h"]);
		expect(selectClientsByLanguages([clangd], ["kotlin", "java"])).toEqual([]);
	});

	it("dedupes when one client serves two requested languages (e.g. clangd serves both cpp and c)", () => {
		const clangd = fakeClient("clangd", [".cpp", ".cc", ".c", ".h"]);
		const result = selectClientsByLanguages([clangd], ["cpp", "c"]);
		expect(result).toHaveLength(1);
		expect(result[0]).toBe(clangd);
	});

	it("does not double-count a client that matches a single requested language via multiple extensions", () => {
		const clangd = fakeClient("clangd", [".cpp", ".cc", ".cxx"]);
		const result = selectClientsByLanguages([clangd], ["cpp"]);
		expect(result).toHaveLength(1);
		expect(result[0]).toBe(clangd);
	});

	it("merges distinct clients across languages", () => {
		const clangd = fakeClient("clangd", [".cpp", ".h"]);
		const jdtls = fakeClient("jdtls", [".java"]);
		const result = selectClientsByLanguages([clangd, jdtls], ["cpp", "java"]);
		expect(result).toHaveLength(2);
		expect(result).toContain(clangd);
		expect(result).toContain(jdtls);
	});

	it("preserves identity dedupe when overlap and unique entries are combined", () => {
		const clangd = fakeClient("clangd", [".cpp", ".c"]);
		const jdtls = fakeClient("jdtls", [".java"]);
		const result = selectClientsByLanguages([clangd, jdtls], ["cpp", "c", "java", "kotlin"]);
		expect(result).toHaveLength(2);
		expect(result).toContain(clangd);
		expect(result).toContain(jdtls);
	});

	it("returns empty array for empty langs", () => {
		const clangd = fakeClient("clangd", [".cpp"]);
		expect(selectClientsByLanguages([clangd], [])).toEqual([]);
	});

	it("returns empty array for empty client iterable", () => {
		expect(selectClientsByLanguages([], ["cpp"])).toEqual([]);
	});
});
