import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as clientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import { findHowUsed } from "@oh-my-pi/pi-coding-agent/lsp/how-used";
import type { Location, LspClient, SymbolInformation } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";
import { TempDir } from "@oh-my-pi/pi-utils";

function makeFakeClient(): LspClient {
	return { name: "fake", config: { command: "fake" } } as unknown as LspClient;
}

interface RangeLite {
	startLine: number;
	startChar: number;
	endLine?: number;
	endChar?: number;
}

function rng(r: RangeLite) {
	return {
		start: { line: r.startLine, character: r.startChar },
		end: { line: r.endLine ?? r.startLine, character: r.endChar ?? r.startChar + 1 },
	};
}

interface MockHandlers {
	workspaceSymbol?: (query: string) => SymbolInformation[] | null;
	references?: (uri: string) => Location[] | null;
}

function installMocks(handlers: MockHandlers, client: LspClient = makeFakeClient()): LspClient {
	vi.spyOn(clientModule, "getClientByLanguage").mockImplementation(lang =>
		lang === "typescript" || lang === "javascript" ? [client] : [],
	);
	vi.spyOn(clientModule, "sendRequest").mockImplementation(
		async (_client: LspClient, method: string, params: unknown) => {
			if (method === "workspace/symbol") {
				const query = (params as { query: string }).query;
				return handlers.workspaceSymbol?.(query) ?? [];
			}
			if (method === "textDocument/references") {
				const uri = (params as { textDocument: { uri: string } }).textDocument.uri;
				return handlers.references?.(uri) ?? [];
			}
			return null;
		},
	);
	return client;
}

describe("findHowUsed", () => {
	let tmp: TempDir;

	beforeEach(() => {
		tmp = TempDir.createSync("@omp-how-used-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await tmp.remove();
	});

	it("reports no clients as an explicit error", async () => {
		vi.spyOn(clientModule, "getClientByLanguage").mockImplementation(() => []);
		const result = await findHowUsed(tmp.path(), "doStuff");
		expect(result.error).toMatch(/no active/i);
		expect(result.definition).toBeNull();
		expect(result.totalHits).toBe(0);
	});

	it("reports symbol-not-found when workspace/symbol returns no exact match", async () => {
		installMocks({
			workspaceSymbol: () => [
				{
					name: "doStuffElse",
					kind: 12,
					location: { uri: "file:///nope.ts", range: rng({ startLine: 0, startChar: 0 }) },
				},
			],
		});
		const result = await findHowUsed(tmp.path(), "doStuff");
		expect(result.error).toMatch(/not found/);
		expect(result.totalHits).toBe(0);
	});

	it("returns def signature + sites with ±2-line context", async () => {
		const sourcePath = path.join(tmp.path(), "src", "lib.ts");
		const callerPath = path.join(tmp.path(), "src", "main.ts");
		await Bun.write(
			sourcePath,
			["", "export function applyEdit(input: string): string {", "  return input;", "}"].join("\n"),
		);
		await Bun.write(
			callerPath,
			[
				"import { applyEdit } from './lib';",
				"// preamble",
				"// preamble2",
				"applyEdit('hi');",
				"// postscript1",
				"// postscript2",
			].join("\n"),
		);

		installMocks({
			workspaceSymbol: () => [
				{
					name: "applyEdit",
					kind: 12,
					location: { uri: fileToUri(sourcePath), range: rng({ startLine: 1, startChar: 16 }) },
				},
			],
			references: () => [
				{
					uri: fileToUri(callerPath),
					range: rng({ startLine: 3, startChar: 0, endChar: 9 }),
				},
			],
		});

		const result = await findHowUsed(tmp.path(), "applyEdit");
		expect(result.error).toBeNull();
		expect(result.definition).not.toBeNull();
		expect(result.definition!.file).toBe(sourcePath);
		expect(result.definition!.line).toBe(2);
		expect(result.definition!.signature).toContain("applyEdit");
		expect(result.totalHits).toBe(1);
		expect(result.uniqueFiles).toBe(1);
		expect(result.sites).toHaveLength(1);
		const site = result.sites[0]!;
		expect(site.file).toBe(callerPath);
		expect(site.line).toBe(4);
		expect(site.hit).toBe("applyEdit('hi');");
		// ±2 lines excluding the hit itself.
		expect(site.context).toEqual(["// preamble", "// preamble2", "// postscript1", "// postscript2"]);
	});

	it("samples down to sampleSize when refs exceed the cap", async () => {
		const sourcePath = path.join(tmp.path(), "src", "lib.ts");
		await Bun.write(sourcePath, "export function fn() {}\n");
		const callerFiles: string[] = [];
		for (let i = 0; i < 5; i++) {
			const cp = path.join(tmp.path(), `c${i}.ts`);
			// Distinct context per file so dedup does not collapse them.
			await Bun.write(cp, [`// header-${i}`, `// header-${i}-b`, "fn();", `// trailer-${i}`].join("\n"));
			callerFiles.push(cp);
		}

		installMocks({
			workspaceSymbol: () => [
				{
					name: "fn",
					kind: 12,
					location: { uri: fileToUri(sourcePath), range: rng({ startLine: 0, startChar: 16 }) },
				},
			],
			references: () =>
				callerFiles.map(f => ({
					uri: fileToUri(f),
					range: rng({ startLine: 2, startChar: 0, endChar: 2 }),
				})),
		});

		const result = await findHowUsed(tmp.path(), "fn", { sampleSize: 2 });
		expect(result.totalHits).toBe(5);
		expect(result.uniqueFiles).toBe(5);
		expect(result.sites).toHaveLength(2);
		expect(result.hidden).toBe(3);
	});
});
