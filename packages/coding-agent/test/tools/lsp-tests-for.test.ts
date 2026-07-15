import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as clientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import {
	findEnclosingCSharpTestBlock,
	findEnclosingTestBlock,
	findTestsFor,
	isTestFile,
} from "@oh-my-pi/pi-coding-agent/lsp/tests-for";
import type { LspClient, Range, SymbolInformation } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";
import { TempDir } from "@oh-my-pi/pi-utils";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("isTestFile", () => {
	it("matches *.test.ts URIs", () => {
		expect(isTestFile("file:///src/foo.test.ts")).toBe(true);
	});
	it("matches *.spec.tsx paths", () => {
		expect(isTestFile("/src/bar.spec.tsx")).toBe(true);
	});
	it("matches *.test.jsx", () => {
		expect(isTestFile("/src/baz.test.jsx")).toBe(true);
	});
	it("does not match plain .ts", () => {
		expect(isTestFile("/src/foo.ts")).toBe(false);
	});
	it("does not match .d.ts", () => {
		expect(isTestFile("/src/foo.d.ts")).toBe(false);
	});
	it("matches every supported C# test attribute in a .cs file", () => {
		const attributes = [
			"[Test]",
			"[UnityTest]",
			"[TestCase(42)]",
			"[TestCaseSource(nameof(Cases))]",
			"[TestFixture]",
			"[Fact]",
			"[Theory]",
			"[TestMethod]",
		];
		for (const attribute of attributes) {
			expect(isTestFile("/src/PlayerTests.cs", `${attribute}\npublic class PlayerTests {}`)).toBe(true);
		}
	});

	it("does not treat an unattributed .cs file or attributed non-C# file as a test", () => {
		expect(isTestFile("/src/Player.cs", "public class Player {}")).toBe(false);
		expect(isTestFile("/src/player.ts", "[Fact]\nexport function player() {}")).toBe(false);
	});
});

describe("findEnclosingTestBlock", () => {
	it("returns the nearest it() block", () => {
		const lines = ["describe('suite A', () => {", "  it('does the thing', () => {", "    myFunc();", "  });", "});"];
		const block = findEnclosingTestBlock(lines, 3);
		expect(block).toEqual({ kind: "it", name: "does the thing", line: 2 });
	});

	it("returns the nearest test() block", () => {
		const lines = ["test('alpha', () => {", "  myFunc();", "});"];
		const block = findEnclosingTestBlock(lines, 2);
		expect(block).toEqual({ kind: "test", name: "alpha", line: 1 });
	});

	it("falls back to describe when no it/test is found", () => {
		const lines = ["describe('suite only', () => {", "  myFunc();", "});"];
		const block = findEnclosingTestBlock(lines, 2);
		expect(block).toEqual({ kind: "describe", name: "suite only", line: 1 });
	});

	it("returns null for top-level code without test markers", () => {
		const lines = ["const x = 1;", "myFunc();", "const y = 2;"];
		expect(findEnclosingTestBlock(lines, 2)).toBeNull();
	});
});

describe("findEnclosingCSharpTestBlock", () => {
	it("labels an NUnit UnityTest coroutine with its fixture and method", () => {
		const lines = [
			"public class PlayerTests",
			"{",
			"    [UnityTest]",
			"    public IEnumerator WaitsForSpawn()",
			"    {",
			"        yield return null;",
			"        Spawn();",
			"    }",
			"}",
		];
		expect(findEnclosingCSharpTestBlock(lines, 7)).toEqual({
			kind: "test",
			name: "PlayerTests.WaitsForSpawn",
			line: 4,
		});
	});

	it("labels an xUnit Fact with its fixture and method", () => {
		const lines = [
			"public sealed class CalculatorTests",
			"{",
			"    [Fact]",
			"    public void AddsTwoNumbers()",
			"    {",
			"        Add(2, 3);",
			"    }",
			"}",
		];
		expect(findEnclosingCSharpTestBlock(lines, 6)).toEqual({
			kind: "test",
			name: "CalculatorTests.AddsTwoNumbers",
			line: 4,
		});
	});
});

// ---------------------------------------------------------------------------
// findTestsFor — drives sendRequest / getClientByLanguage via vi.spyOn
// ---------------------------------------------------------------------------

function makeFakeClient(): LspClient {
	return { name: "fake", config: { command: "fake" } } as unknown as LspClient;
}

interface RangeLite {
	startLine: number;
	startChar: number;
	endLine?: number;
	endChar?: number;
}

function rng(r: RangeLite): Range {
	return {
		start: { line: r.startLine, character: r.startChar },
		end: { line: r.endLine ?? r.startLine, character: r.endChar ?? r.startChar + 1 },
	};
}

interface MockHandlers {
	workspaceSymbol?: (query: string) => SymbolInformation[] | null;
	prepareCallHierarchy?: (uri: string) => unknown;
	incomingCalls?: (item: { uri: string }) => unknown;
}

function installMocks(
	handlers: MockHandlers,
	client: LspClient = makeFakeClient(),
	languages: readonly string[] = ["typescript", "javascript"],
): LspClient {
	vi.spyOn(clientModule, "getClientByLanguage").mockImplementation(lang => (languages.includes(lang) ? [client] : []));

	vi.spyOn(clientModule, "sendRequest").mockImplementation(
		async (_client: LspClient, method: string, params: unknown) => {
			if (method === "workspace/symbol") {
				const query = (params as { query: string }).query;
				return handlers.workspaceSymbol?.(query) ?? [];
			}
			if (method === "textDocument/prepareCallHierarchy") {
				const uri = (params as { textDocument: { uri: string } }).textDocument.uri;
				const handler = handlers.prepareCallHierarchy;
				if (!handler) return [];
				const result = handler(uri);
				if (result instanceof Error) throw result;
				return result;
			}
			if (method === "callHierarchy/incomingCalls") {
				const item = (params as { item: { uri: string } }).item;
				const handler = handlers.incomingCalls;
				if (!handler) return [];
				const result = handler(item);
				if (result instanceof Error) throw result;
				return result;
			}
			return null;
		},
	);

	return client;
}

describe("findTestsFor", () => {
	let tmp: TempDir;

	beforeEach(() => {
		tmp = TempDir.createSync("@omp-tests-for-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await tmp.remove();
	});

	it("returns one hit with enclosingBlock for a single test caller", async () => {
		const sourcePath = path.join(tmp.path(), "src", "foo.ts");
		const testPath = path.join(tmp.path(), "src", "foo.test.ts");
		await Bun.write(sourcePath, "export function myFunc() {}\n");
		await Bun.write(
			testPath,
			["describe('my suite', () => {", "  it('calls myFunc', () => {", "    myFunc();", "  });", "});", ""].join(
				"\n",
			),
		);

		installMocks({
			workspaceSymbol: () => [
				{
					name: "myFunc",
					kind: 12,
					location: { uri: fileToUri(sourcePath), range: rng({ startLine: 0, startChar: 16 }) },
				},
			],
			prepareCallHierarchy: uri => [
				{
					name: "myFunc",
					kind: 12,
					uri,
					range: rng({ startLine: 0, startChar: 16 }),
					selectionRange: rng({ startLine: 0, startChar: 16 }),
				},
			],
			incomingCalls: () => [
				{
					from: {
						name: "calls myFunc",
						kind: 12,
						uri: fileToUri(testPath),
						range: rng({ startLine: 1, startChar: 2 }),
						selectionRange: rng({ startLine: 1, startChar: 2 }),
					},
					fromRanges: [rng({ startLine: 2, startChar: 4, endChar: 10 })],
				},
			],
		});

		const result = await findTestsFor(tmp.path(), "myFunc");
		expect(result.error).toBeNull();
		expect(result.declarationLocation).toEqual({ file: sourcePath, line: 1 });
		expect(result.tests).toHaveLength(1);
		const hit = result.tests[0]!;
		expect(hit.file).toBe(testPath);
		expect(hit.callerLine).toBe(3);
		expect(hit.enclosingBlock).toEqual({ kind: "it", name: "calls myFunc", line: 2 });
	});

	it("discovers an attributed C# test through the csharp call-hierarchy client", async () => {
		const sourcePath = path.join(tmp.path(), "src", "Combat.cs");
		const testPath = path.join(tmp.path(), "tests", "CombatTests.cs");
		await Bun.write(sourcePath, "public class Combat { public void Damage() {} }\n");
		await Bun.write(
			testPath,
			[
				"public class CombatTests",
				"{",
				"    [Fact]",
				"    public void DamagesTheTarget()",
				"    {",
				"        Damage();",
				"    }",
				"}",
				"",
			].join("\n"),
		);

		const client = makeFakeClient();
		installMocks(
			{
				workspaceSymbol: () => [
					{
						name: "Damage",
						kind: 6,
						location: { uri: fileToUri(sourcePath), range: rng({ startLine: 0, startChar: 34 }) },
					},
				],
				prepareCallHierarchy: uri => [
					{
						name: "Damage",
						kind: 6,
						uri,
						range: rng({ startLine: 0, startChar: 34 }),
						selectionRange: rng({ startLine: 0, startChar: 34 }),
					},
				],
				incomingCalls: () => [
					{
						from: {
							name: "DamagesTheTarget",
							kind: 6,
							uri: fileToUri(testPath),
							range: rng({ startLine: 3, startChar: 16 }),
							selectionRange: rng({ startLine: 3, startChar: 16 }),
						},
						fromRanges: [rng({ startLine: 5, startChar: 8, endChar: 14 })],
					},
				],
			},
			client,
			["csharp"],
		);

		const result = await findTestsFor(tmp.path(), "Damage");
		expect(result.error).toBeNull();
		expect(result.tests).toEqual([
			{
				file: testPath,
				callerLine: 6,
				enclosingBlock: { kind: "test", name: "CombatTests.DamagesTheTarget", line: 4 },
			},
		]);
	});

	it("returns empty tests with no error when callHierarchy yields no callers", async () => {
		const sourcePath = path.join(tmp.path(), "src", "foo.ts");
		await Bun.write(sourcePath, "export function myFunc() {}\n");

		installMocks({
			workspaceSymbol: () => [
				{
					name: "myFunc",
					kind: 12,
					location: { uri: fileToUri(sourcePath), range: rng({ startLine: 0, startChar: 16 }) },
				},
			],
			prepareCallHierarchy: uri => [
				{
					name: "myFunc",
					kind: 12,
					uri,
					range: rng({ startLine: 0, startChar: 16 }),
					selectionRange: rng({ startLine: 0, startChar: 16 }),
				},
			],
			incomingCalls: () => [],
		});

		const result = await findTestsFor(tmp.path(), "myFunc");
		expect(result.error).toBeNull();
		expect(result.tests).toEqual([]);
	});

	it("returns multiple hits with distinct enclosing blocks for multiple callers in one file", async () => {
		const sourcePath = path.join(tmp.path(), "src", "foo.ts");
		const testPath = path.join(tmp.path(), "src", "foo.test.ts");
		await Bun.write(sourcePath, "export function myFunc() {}\n");
		await Bun.write(
			testPath,
			[
				"describe('outer', () => {",
				"  it('first case', () => {",
				"    myFunc();",
				"  });",
				"  it('second case', () => {",
				"    myFunc();",
				"  });",
				"});",
				"",
			].join("\n"),
		);

		installMocks({
			workspaceSymbol: () => [
				{
					name: "myFunc",
					kind: 12,
					location: { uri: fileToUri(sourcePath), range: rng({ startLine: 0, startChar: 16 }) },
				},
			],
			prepareCallHierarchy: uri => [
				{
					name: "myFunc",
					kind: 12,
					uri,
					range: rng({ startLine: 0, startChar: 16 }),
					selectionRange: rng({ startLine: 0, startChar: 16 }),
				},
			],
			incomingCalls: () => [
				{
					from: {
						name: "first case",
						kind: 12,
						uri: fileToUri(testPath),
						range: rng({ startLine: 1, startChar: 2 }),
						selectionRange: rng({ startLine: 1, startChar: 2 }),
					},
					fromRanges: [rng({ startLine: 2, startChar: 4, endChar: 10 })],
				},
				{
					from: {
						name: "second case",
						kind: 12,
						uri: fileToUri(testPath),
						range: rng({ startLine: 4, startChar: 2 }),
						selectionRange: rng({ startLine: 4, startChar: 2 }),
					},
					fromRanges: [rng({ startLine: 5, startChar: 4, endChar: 10 })],
				},
			],
		});

		const result = await findTestsFor(tmp.path(), "myFunc");
		expect(result.error).toBeNull();
		expect(result.tests).toHaveLength(2);
		expect(result.tests[0]).toEqual({
			file: testPath,
			callerLine: 3,
			enclosingBlock: { kind: "it", name: "first case", line: 2 },
		});
		expect(result.tests[1]).toEqual({
			file: testPath,
			callerLine: 6,
			enclosingBlock: { kind: "it", name: "second case", line: 5 },
		});
	});

	it("filters out callers from non-test files before any block scan", async () => {
		const sourcePath = path.join(tmp.path(), "src", "foo.ts");
		const helperPath = path.join(tmp.path(), "src", "helper.ts");
		await Bun.write(sourcePath, "export function myFunc() {}\n");

		installMocks({
			workspaceSymbol: () => [
				{
					name: "myFunc",
					kind: 12,
					location: { uri: fileToUri(sourcePath), range: rng({ startLine: 0, startChar: 16 }) },
				},
			],
			prepareCallHierarchy: uri => [
				{
					name: "myFunc",
					kind: 12,
					uri,
					range: rng({ startLine: 0, startChar: 16 }),
					selectionRange: rng({ startLine: 0, startChar: 16 }),
				},
			],
			incomingCalls: () => [
				{
					from: {
						name: "helper",
						kind: 12,
						uri: fileToUri(helperPath),
						range: rng({ startLine: 0, startChar: 0 }),
						selectionRange: rng({ startLine: 0, startChar: 0 }),
					},
					fromRanges: [rng({ startLine: 5, startChar: 2, endChar: 10 })],
				},
			],
		});

		const result = await findTestsFor(tmp.path(), "myFunc");
		expect(result.error).toBeNull();
		expect(result.tests).toEqual([]);
	});

	it("returns 'symbol not found' when workspace/symbol yields no exact match", async () => {
		installMocks({
			workspaceSymbol: () => [
				// fuzzy hit with a different name — must be filtered out
				{
					name: "myFuncWrapper",
					kind: 12,
					location: { uri: "file:///x.ts", range: rng({ startLine: 0, startChar: 0 }) },
				},
			],
		});

		const result = await findTestsFor(tmp.path(), "myFunc");
		expect(result.error).toBe("symbol not found");
		expect(result.declarationLocation).toBeNull();
		expect(result.tests).toEqual([]);
	});

	it("returns 'call hierarchy unsupported' when the LSP server reports method-not-found", async () => {
		const sourcePath = path.join(tmp.path(), "src", "foo.ts");
		await Bun.write(sourcePath, "export function myFunc() {}\n");

		installMocks({
			workspaceSymbol: () => [
				{
					name: "myFunc",
					kind: 12,
					location: { uri: fileToUri(sourcePath), range: rng({ startLine: 0, startChar: 16 }) },
				},
			],
			prepareCallHierarchy: () => Object.assign(new Error("Method not found"), { code: -32601 }),
		});

		const result = await findTestsFor(tmp.path(), "myFunc");
		expect(result.error).toBe("call hierarchy unsupported");
		expect(result.declarationLocation).toEqual({ file: sourcePath, line: 1 });
		expect(result.tests).toEqual([]);
	});
});
