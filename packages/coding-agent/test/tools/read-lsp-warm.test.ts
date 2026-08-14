/**
 * Test for read tool's pre-warm-LSP behavior. After a successful local
 * file read, the read tool fires `ensureFileOpen` against any configured
 * LSP server fire-and-forget. This makes the file's diagnostics available
 * for the NEW-only filter when the model later edits it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { LspClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { type ptree, TempDir } from "@oh-my-pi/pi-utils";

const TEST_SERVER: ServerConfig = {
	command: "test-lsp",
	fileTypes: [".ts"],
	rootMarkers: [],
};

function createClient(cwd: string, config: ServerConfig): LspClient {
	return {
		name: "test-lsp",
		status: "ready",
		cwd,
		config,
		proc: {} as ptree.ChildProcess<"pipe">,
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

function makeSession(cwd: string) {
	return {
		cwd,
		hasEditTool: true,
		settings: {
			get: (key: string) => {
				if (key === "fetch.enabled") return false;
				if (key === "read.summarize.prose") return false;
				return undefined;
			},
		},
		// Minimum surface for the read tool's local-file path. Cast at call site.
	};
}

describe("read tool — pre-warm LSP", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-read-warm-");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	it("fires ensureFileOpen for the read file when an LSP server is configured", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		await Bun.write(filePath, "export const x = 1;\n");

		const client = createClient(tempDir.path(), TEST_SERVER);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);

		const ensureSpy = vi.spyOn(lspClient, "ensureFileOpen").mockResolvedValue();

		const tool = new ReadTool(makeSession(tempDir.path()) as unknown as ToolSession);
		await tool.execute("call-1", { path: filePath });

		// Fire-and-forget — wait briefly for the IIFE to settle
		await Bun.sleep(50);

		expect(ensureSpy).toHaveBeenCalledTimes(1);
		expect(ensureSpy.mock.calls[0]?.[0]).toBe(client);
		expect(ensureSpy.mock.calls[0]?.[1]).toBe(filePath);
	});

	it("does NOT fire ensureFileOpen when no LSP server is configured", async () => {
		const filePath = path.join(tempDir.path(), "example.unknown");
		await Bun.write(filePath, "no language\n");

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([]);

		const ensureSpy = vi.spyOn(lspClient, "ensureFileOpen").mockResolvedValue();

		const tool = new ReadTool(makeSession(tempDir.path()) as unknown as ToolSession);
		await tool.execute("call-1", { path: filePath });

		await Bun.sleep(50);

		expect(ensureSpy).not.toHaveBeenCalled();
	});

	it("skips linter clients (createClient) — they don't maintain an open-file set", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		await Bun.write(filePath, "export const x = 1;\n");

		const linterServer: ServerConfig = {
			...TEST_SERVER,
			isLinter: true,
			createClient: (() => ({})) as unknown as ServerConfig["createClient"],
		};
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-linter", linterServer]]);

		const getOrCreateSpy = vi.spyOn(lspClient, "getOrCreateClient");
		const ensureSpy = vi.spyOn(lspClient, "ensureFileOpen").mockResolvedValue();

		const tool = new ReadTool(makeSession(tempDir.path()) as unknown as ToolSession);
		await tool.execute("call-1", { path: filePath });

		await Bun.sleep(50);

		expect(getOrCreateSpy).not.toHaveBeenCalled();
		expect(ensureSpy).not.toHaveBeenCalled();
	});

	it("does not throw if ensureFileOpen rejects — read still succeeds", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		await Bun.write(filePath, "export const x = 1;\n");

		const client = createClient(tempDir.path(), TEST_SERVER);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "ensureFileOpen").mockRejectedValue(new Error("LSP exploded"));

		const tool = new ReadTool(makeSession(tempDir.path()) as unknown as ToolSession);
		const result = await tool.execute("call-1", { path: filePath });

		await Bun.sleep(50);

		// Read returns its content normally
		expect(result.content[0]).toMatchObject({ type: "text" });
	});
});
