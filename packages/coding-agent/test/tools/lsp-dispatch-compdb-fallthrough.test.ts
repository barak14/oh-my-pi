/**
 * Dispatch-layer test for the compdb-gap fall-through hook on the
 * `lsp symbols` document-symbols branch.
 *
 * Builds a synthetic C/C++ workspace WITHOUT a `compile_commands.json`,
 * spies the LSP `documentSymbol` path to return an empty list, and
 * asserts the response includes the `[compdb-gap]` block + a recipe.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { LspClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-compdb-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

function asText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

function buildMockClient(): LspClient {
	const server: ServerConfig = { command: "test-clangd", fileTypes: ["cpp", "c", "h", "hpp", "cc"], rootMarkers: [] };
	return {
		name: "test-clangd",
		status: "ready",
		cwd,
		config: server,
		proc: {
			stdin: { write() {}, flush: async () => {} },
		} as unknown as LspClient["proc"],
		requestId: 0,
		diagnostics: new Map(),
		diagnosticsVersion: 0,
		diagnosticsEpoch: 0,
		hasReceivedPushDiagnostics: false,
		pullResultIds: new Map(),
		openFiles: new Map(),
		pendingRequests: new Map(),
		messageBuffer: new Uint8Array(),
		isReading: false,
		lastActivity: Date.now(),
		writeQueue: Promise.resolve(),
		activeProgressTokens: new Set(),
		projectLoaded: Promise.resolve(),
		resolveProjectLoaded: () => {},
	};
}

function installLspMocks(): { client: LspClient; server: ServerConfig } {
	const server: ServerConfig = { command: "test-clangd", fileTypes: ["cpp", "c", "h", "hpp", "cc"], rootMarkers: [] };
	const client = buildMockClient();
	vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: { "test-clangd": server }, idleTimeoutMs: undefined });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-clangd", server]]);
	vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
	vi.spyOn(lspClient, "ensureFileOpen").mockResolvedValue();
	vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_c, method) => {
		if (method === "textDocument/documentSymbol") return [];
		return null;
	});
	return { client, server };
}

describe("lsp dispatch — compdb-gap fall-through", () => {
	it("appends compdb-gap recipe block when document-symbols returns empty for a C++ file with no compile_commands.json", async () => {
		await write("foo.cpp", "void foo() {}\n");
		installLspMocks();
		const tool = new LspTool({ cwd, settings: Settings.isolated() } as ToolSession);
		const result = await tool.execute("compdb-1", {
			action: "symbols",
			file: "foo.cpp",
			timeout: 5,
		});
		const text = asText(result);
		expect(text).toContain("No symbols found");
		expect(text).toContain("[compdb-gap]");
		expect(text).toContain("Rebuild via:");
		// Recipe is non-empty (varies by AOSP version detection).
		expect(text).toMatch(/\$ \S+/);
	});

	it("does NOT append compdb-gap block for non-C/C++ files", async () => {
		await write("foo.ts", "export const x = 1;\n");
		const server: ServerConfig = { command: "test-tsserver", fileTypes: ["ts"], rootMarkers: [] };
		const client = buildMockClient();
		client.name = "test-tsserver";
		client.config = server;
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
			servers: { "test-tsserver": server },
			idleTimeoutMs: undefined,
		});
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-tsserver", server]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "ensureFileOpen").mockResolvedValue();
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_c, method) => {
			if (method === "textDocument/documentSymbol") return [];
			return null;
		});
		const tool = new LspTool({ cwd, settings: Settings.isolated() } as ToolSession);
		const result = await tool.execute("compdb-2", {
			action: "symbols",
			file: "foo.ts",
			timeout: 5,
		});
		const text = asText(result);
		expect(text).toContain("No symbols found");
		expect(text).not.toContain("[compdb-gap]");
	});

	it("does NOT append compdb-gap block when the C++ file IS covered by a compile_commands.json", async () => {
		const cppAbs = path.join(cwd, "foo.cpp");
		await write("foo.cpp", "void foo() {}\n");
		await write(
			"compile_commands.json",
			JSON.stringify([{ directory: cwd, file: cppAbs, command: "clang++ -c foo.cpp" }]),
		);
		installLspMocks();
		const tool = new LspTool({ cwd, settings: Settings.isolated() } as ToolSession);
		const result = await tool.execute("compdb-3", {
			action: "symbols",
			file: "foo.cpp",
			timeout: 5,
		});
		const text = asText(result);
		expect(text).toContain("No symbols found");
		expect(text).not.toContain("[compdb-gap]");
	});
});
