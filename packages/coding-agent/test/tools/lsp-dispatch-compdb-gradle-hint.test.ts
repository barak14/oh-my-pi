/**
 * Dispatch-layer tests for the Gradle-aware refinement of the compdb-gap hook
 * (Wave 5 / A3.4 sub-task `g`).
 *
 * Verifies that when a C/C++ file is under a Gradle module, the document-symbols
 * empty-result branch emits a Gradle-specific recipe; otherwise the existing
 * AOSP recipe still fires (Wave-4 regression).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";
import type { LspClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-grad-hint-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	clearAllForTest();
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
	const server: ServerConfig = {
		command: "test-clangd",
		fileTypes: ["cpp", "c", "h", "hpp", "cc"],
		rootMarkers: [],
	};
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

function installLspMocks(): void {
	const server: ServerConfig = {
		command: "test-clangd",
		fileTypes: ["cpp", "c", "h", "hpp", "cc"],
		rootMarkers: [],
	};
	const client = buildMockClient();
	vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
		servers: { "test-clangd": server },
		idleTimeoutMs: undefined,
	});
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-clangd", server]]);
	vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
	vi.spyOn(lspClient, "ensureFileOpen").mockResolvedValue();
	vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_c, method) => {
		if (method === "textDocument/documentSymbol") return [];
		return null;
	});
}

describe("lsp dispatch — compdb-gap Gradle hint", () => {
	it("emits the Gradle-specific recipe when the .cpp is under a declared Gradle module", async () => {
		await write("settings.gradle", 'include(":native")\n');
		await write("native/build.gradle", "// native module build\n");
		await write("native/src/main/cpp/foo.cpp", "void foo() {}\n");
		installLspMocks();
		const result = await new LspTool({ cwd, settings: Settings.isolated() } as ToolSession).execute("g-1", {
			action: "symbols",
			file: "native/src/main/cpp/foo.cpp",
			timeout: 5,
		});
		const text = asText(result);
		expect(text).toContain("No symbols found");
		expect(text).toContain("[compdb-gap]");
		expect(text).toContain("Gradle module `:native`");
		expect(text).toContain("./gradlew :native:assembleRelease");
		// Ensure the AOSP recipe header is NOT emitted when Gradle wins.
		expect(text).not.toContain("AOSP tree may not have been built");
	});

	it("falls back to the AOSP recipe when the .cpp is outside any Gradle module", async () => {
		await write("foo.cpp", "void foo() {}\n");
		installLspMocks();
		const result = await new LspTool({ cwd, settings: Settings.isolated() } as ToolSession).execute("g-2", {
			action: "symbols",
			file: "foo.cpp",
			timeout: 5,
		});
		const text = asText(result);
		expect(text).toContain("No symbols found");
		expect(text).toContain("[compdb-gap]");
		expect(text).toContain("AOSP tree may not have been built");
		expect(text).not.toContain("Gradle module");
	});

	it("Wave-4 regression: still emits the AOSP gap when .cpp has no compile_commands and no Gradle ancestor", async () => {
		// Same as the existing fall-through test but kept here so the Gradle path
		// cannot regress the original Wave-4 contract.
		await write("vendor/util/util.cpp", "void util() {}\n");
		installLspMocks();
		const result = await new LspTool({ cwd, settings: Settings.isolated() } as ToolSession).execute("g-3", {
			action: "symbols",
			file: "vendor/util/util.cpp",
			timeout: 5,
		});
		const text = asText(result);
		expect(text).toContain("No symbols found");
		expect(text).toContain("[compdb-gap]");
		expect(text).toContain("Rebuild via:");
		expect(text).toMatch(/\$ \S+/);
		expect(text).not.toContain("Gradle module");
	});
});
