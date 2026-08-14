/**
 * Integration test for importer fan-out inside the writethrough.
 * Sets up a real TS file tree (util.ts + consumer.ts) and verifies that
 * editing util.ts surfaces diagnostics from the consumer importer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createLspWritethrough } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { Diagnostic, LspClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";
import { type ptree, TempDir } from "@oh-my-pi/pi-utils";

const TEST_SERVER: ServerConfig = {
	command: "test-lsp",
	fileTypes: [".ts"],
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

async function write(root: string, relPath: string, content: string): Promise<void> {
	const full = path.join(root, relPath);
	await fs.mkdir(path.dirname(full), { recursive: true });
	await Bun.write(full, content);
}

describe("LSP writethrough — importer fan-out", () => {
	let tempDir: TempDir;
	let root: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-lsp-importer-fanout-");
		root = tempDir.path();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	function setupMocks(client: LspClient, perFileDiagnostics: Map<string, Diagnostic[]>) {
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "ensureFileOpen").mockImplementation(async (mockClient, filePath) => {
			const uri = fileToUri(filePath);
			if (!mockClient.openFiles.has(uri)) {
				mockClient.openFiles.set(uri, { version: 1, languageId: "typescript" });
			}
			// On open, publish whatever diagnostics this file is configured with
			const diagnostics = perFileDiagnostics.get(filePath) ?? [];
			publishDiagnostics(mockClient, uri, diagnostics, mockClient.openFiles.get(uri)?.version ?? null);
		});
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
			const diagnostics = perFileDiagnostics.get(savedFilePath) ?? [];
			setTimeout(() => {
				publishDiagnostics(mockClient, savedUri, diagnostics, mockClient.openFiles.get(savedUri)?.version ?? null);
			}, 10);
		});
	}

	it("surfaces an importer's diagnostic after editing the imported file", async () => {
		await write(root, "util.ts", "export const x: number = 1;\n");
		await write(root, "consumer.ts", "import { x } from './util';\nexport const y = x + 1;\n");

		const client = createClient(root, TEST_SERVER);

		// util.ts has no diagnostics post-edit; consumer.ts has a fresh one
		// (the importer-fan-out uses ensureFileOpen which publishes for consumer)
		const perFile = new Map<string, Diagnostic[]>([
			[path.join(root, "util.ts"), []],
			[path.join(root, "consumer.ts"), [diag("Type error in consumer", 1, "TS2322")]],
		]);
		setupMocks(client, perFile);

		const writethrough = createLspWritethrough(root, {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(path.join(root, "util.ts"), "export const x: string = 'a';\n");

		expect(result).toBeDefined();
		expect(result?.importers).toBeDefined();
		expect(result?.importers).toHaveLength(1);
		expect(result?.importers?.[0]?.file).toContain("consumer.ts");
		expect(result?.importers?.[0]?.messages[0]).toContain("Type error in consumer");
		expect(result?.importers?.[0]?.errored).toBe(true);
	});

	it("does NOT include importers in the result when none have diagnostics", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		await write(root, "consumer.ts", "import { x } from './util';\nexport const y = x;\n");

		const client = createClient(root, TEST_SERVER);

		// Both files clean
		const perFile = new Map<string, Diagnostic[]>([
			[path.join(root, "util.ts"), []],
			[path.join(root, "consumer.ts"), []],
		]);
		setupMocks(client, perFile);

		const writethrough = createLspWritethrough(root, {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(path.join(root, "util.ts"), "export const x = 2;\n");

		expect(result).toBeDefined();
		expect(result?.importers).toBeUndefined();
	});

	it("env var OMP_LSP_IMPORTER_FANOUT=false skips fan-out entirely", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		await write(root, "consumer.ts", "import { x } from './util';\nexport const y = x;\n");

		const client = createClient(root, TEST_SERVER);
		const perFile = new Map<string, Diagnostic[]>([
			[path.join(root, "util.ts"), []],
			[path.join(root, "consumer.ts"), [diag("Type error in consumer", 1, "TS2322")]],
		]);
		setupMocks(client, perFile);

		const original = process.env.OMP_LSP_IMPORTER_FANOUT;
		process.env.OMP_LSP_IMPORTER_FANOUT = "false";
		try {
			const writethrough = createLspWritethrough(root, {
				enableFormat: false,
				enableDiagnostics: true,
			});
			const result = await writethrough(path.join(root, "util.ts"), "export const x = 2;\n");

			expect(result).toBeDefined();
			expect(result?.importers).toBeUndefined();
		} finally {
			if (original === undefined) {
				delete process.env.OMP_LSP_IMPORTER_FANOUT;
			} else {
				process.env.OMP_LSP_IMPORTER_FANOUT = original;
			}
		}
	});

	it("non-TS/JS targets don't trigger any fan-out work", async () => {
		await write(root, "util.py", "x = 1\n");
		await write(root, "consumer.ts", "import { x } from './util';\n");

		const client = createClient(root, TEST_SERVER);
		const perFile = new Map<string, Diagnostic[]>([[path.join(root, "util.py"), []]]);
		setupMocks(client, perFile);

		const writethrough = createLspWritethrough(root, {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(path.join(root, "util.py"), "x = 2\n");

		expect(result?.importers).toBeUndefined();
	});
});
