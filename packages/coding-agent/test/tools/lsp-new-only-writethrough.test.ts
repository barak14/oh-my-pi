/**
 * Integration test for the NEW-only diagnostic filter inside the writethrough.
 * Exercises the full runLspWritethrough → capturePreEditDiagnostics →
 * getDiagnosticsForFile path with a mocked LSP client carrying pre-edit
 * diagnostics, verifying the post-edit set is filtered correctly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createLspWritethrough } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { Diagnostic, LspClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";
import { type ptree, TempDir } from "@oh-my-pi/pi-utils";

const TEST_SERVER: ServerConfig = {
	command: "test-lsp",
	fileTypes: ["ts"],
	rootMarkers: [],
};

function diag(message: string, line: number, code?: string | number): Diagnostic {
	return {
		message,
		severity: 1,
		code,
		range: {
			start: { line, character: 0 },
			end: { line, character: 1 },
		},
	};
}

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

function publishDiagnostics(client: LspClient, uri: string, diagnostics: Diagnostic[], version: number | null): void {
	client.diagnostics.set(uri, { diagnostics, version, epoch: 0 });
	client.diagnosticsVersion += 1;
}

describe("LSP writethrough — NEW-only diagnostic filter", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-lsp-new-only-");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	function setupMocks(client: LspClient, postEditDiagnostics: Diagnostic[]) {
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			const syncedUri = fileToUri(syncedFilePath);
			const openFile = mockClient.openFiles.get(syncedUri);
			if (openFile) {
				openFile.version += 1;
			} else {
				mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript" });
			}
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async (mockClient, savedFilePath) => {
			const savedUri = fileToUri(savedFilePath);
			setTimeout(() => {
				publishDiagnostics(
					mockClient,
					savedUri,
					postEditDiagnostics,
					mockClient.openFiles.get(savedUri)?.version ?? null,
				);
			}, 10);
		});
	}

	it("suppresses pre-existing diagnostics when post-edit set is identical", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript" });

		// File already has 2 diagnostics before the edit
		const preExisting = [diag("Cannot find name 'X'", 5, "TS2304"), diag("Cannot find name 'Y'", 10, "TS2304")];
		publishDiagnostics(client, uri, preExisting, 1);

		// Post-edit returns the same 2 diagnostics — edit didn't fix or introduce anything
		setupMocks(client, preExisting);

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value = 2;\n");

		expect(result).toBeDefined();
		expect(result?.messages).toEqual([]);
		expect(result?.summary).toBe("OK (2 pre-existing suppressed)");
		expect(result?.errored).toBe(false);
		expect(result?.suppressedCount).toBe(2);
	});

	it("surfaces only NEW diagnostics when edit introduces a regression on top of pre-existing", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript" });

		// File has 1 pre-existing
		publishDiagnostics(client, uri, [diag("Cannot find name 'OldX'", 5, "TS2304")], 1);

		// Post-edit: the pre-existing one is still there, plus a new one introduced by the edit
		setupMocks(client, [
			diag("Cannot find name 'OldX'", 5, "TS2304"),
			diag("Type 'string' is not assignable to type 'number'", 12, "TS2322"),
		]);

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value = 'x';\n");

		expect(result).toBeDefined();
		expect(result?.messages).toHaveLength(1);
		// Only the NEW TS2322 surfaces
		expect(result?.messages[0]).toContain("Type 'string' is not assignable");
		expect(result?.suppressedCount).toBe(1);
		expect(result?.errored).toBe(true);
	});

	it("returns full set when there's no pre-edit baseline (file was never analyzed)", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript" });
		// NO pre-existing diagnostics — client.diagnostics is empty for this URI

		setupMocks(client, [diag("Cannot find name 'X'", 5, "TS2304")]);

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value = 2;\n");

		expect(result).toBeDefined();
		expect(result?.messages).toHaveLength(1);
		expect(result?.suppressedCount).toBeUndefined();
	});

	it("env var OMP_LSP_NEW_ONLY=false disables the filter", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript" });

		const preExisting = [diag("Cannot find name 'X'", 5, "TS2304")];
		publishDiagnostics(client, uri, preExisting, 1);
		setupMocks(client, preExisting);

		const original = process.env.OMP_LSP_NEW_ONLY;
		process.env.OMP_LSP_NEW_ONLY = "false";
		try {
			const writethrough = createLspWritethrough(tempDir.path(), {
				enableFormat: false,
				enableDiagnostics: true,
			});
			const result = await writethrough(filePath, "export const value = 2;\n");

			// With filter disabled, the pre-existing diagnostic is NOT suppressed
			expect(result?.messages).toHaveLength(1);
			expect(result?.suppressedCount).toBeUndefined();
		} finally {
			if (original === undefined) {
				delete process.env.OMP_LSP_NEW_ONLY;
			} else {
				process.env.OMP_LSP_NEW_ONLY = original;
			}
		}
	});
});
