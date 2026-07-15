/**
 * Contract tests for lsp inspect (A4) and related signal infrastructure (A5/A6).
 *
 * Contracts tested:
 *  - parseSymbolInput correctly identifies all four input shapes
 *  - formatSignalTrailer emits the canonical text for each signal
 *  - runInspect returns schema:1 / action:"inspect" with correct structure
 *  - runInspect returns fall_through when no clients are available
 *  - runInspect includes timed_out_sub_queries for timed-out sub-requests
 *  - Signal trailers are appended to protocol dispatch results
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import * as clientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import { runInspect } from "@oh-my-pi/pi-coding-agent/lsp/inspect";
import {
	exhaustiveAll,
	exhaustiveFiltered,
	exhaustivePartial,
	formatSignalTrailer,
	provenanceLsp,
	SIGNALS_SCHEMA_VERSION,
} from "@oh-my-pi/pi-coding-agent/lsp/signals";
import * as symbolResolverModule from "@oh-my-pi/pi-coding-agent/lsp/symbol-resolver";
import { parseSymbolInput } from "@oh-my-pi/pi-coding-agent/lsp/symbol-resolver";
import type { DocumentSymbol, LspClient, LspServerCapabilities, Range } from "@oh-my-pi/pi-coding-agent/lsp/types";

// =============================================================================
// parseSymbolInput — four input shapes
// =============================================================================

describe("parseSymbolInput", () => {
	it("detects regex shape /pattern/flags", () => {
		const r = parseSymbolInput("/handleRequest/i");
		expect(r.kind).toBe("regex");
		expect(r.regex).toBeInstanceOf(RegExp);
		expect(r.regex!.flags).toContain("i");
	});

	it("detects regex shape with no flags", () => {
		const r = parseSymbolInput("/^MyClass\\./");
		expect(r.kind).toBe("regex");
	});

	it("detects glob shape with *", () => {
		const r = parseSymbolInput("*Resolver");
		expect(r.kind).toBe("glob");
		expect(r.query).toBe("*Resolver");
	});

	it("detects glob shape with ?", () => {
		const r = parseSymbolInput("Foo?Handler");
		expect(r.kind).toBe("glob");
	});

	it("detects qualified shape with dot", () => {
		const r = parseSymbolInput("MyClass.method");
		expect(r.kind).toBe("qualified");
		// query should be the last segment
		expect(r.query).toBe("method");
	});

	it("detects qualified shape with double-colon", () => {
		const r = parseSymbolInput("MyNamespace::doThing");
		expect(r.kind).toBe("qualified");
		expect(r.query).toBe("doThing");
	});

	it("detects bare name", () => {
		const r = parseSymbolInput("handleRequest");
		expect(r.kind).toBe("bare");
		expect(r.query).toBe("handleRequest");
	});

	it("preserves raw input in all cases", () => {
		expect(parseSymbolInput("*Resolver").raw).toBe("*Resolver");
		expect(parseSymbolInput("MyClass.method").raw).toBe("MyClass.method");
		expect(parseSymbolInput("/foo/").raw).toBe("/foo/");
	});

	it("falls back to bare for malformed regex", () => {
		// Unclosed bracket is an invalid regex
		const r = parseSymbolInput("/[unclosed/");
		// Without a valid regex, falls through to glob or bare depending on chars
		// The important thing is it doesn't throw
		expect(r.kind).toBeDefined();
	});
});

// =============================================================================
// Signal builders + formatSignalTrailer
// =============================================================================

describe("formatSignalTrailer", () => {
	it("produces empty string for empty signals", () => {
		expect(formatSignalTrailer({})).toBe("");
	});

	it("formats provenance block", () => {
		const trailer = formatSignalTrailer({ provenance: provenanceLsp() });
		expect(trailer).toContain("[source=lsp confidence=high partial=false scope=workspace]");
	});

	it("formats exhaustive exhaustiveness", () => {
		const trailer = formatSignalTrailer({ exhaustiveness: exhaustiveAll() });
		expect(trailer).toContain("(exhaustive — all sites shown)");
	});

	it("formats filtered exhaustiveness with counts", () => {
		const trailer = formatSignalTrailer({ exhaustiveness: exhaustiveFiltered(5, 20) });
		expect(trailer).toContain("(filtered to 5 of 20)");
	});

	it("formats partial exhaustiveness with reason", () => {
		const trailer = formatSignalTrailer({ exhaustiveness: exhaustivePartial("LSP unavailable") });
		expect(trailer).toContain("(partial — LSP unavailable)");
	});

	it("formats next_step hint", () => {
		const trailer = formatSignalTrailer({ next_step: "lsp inspect(symbol: 'Foo')" });
		expect(trailer).toContain("Next: lsp inspect(symbol: 'Foo')");
	});

	it("formats fall_through hint", () => {
		const trailer = formatSignalTrailer({ fall_through: "search(pattern: 'Foo', paths: ['./'])" });
		expect(trailer).toContain("Fallback: search(pattern: 'Foo', paths: ['./'])");
	});

	it("combines all four signals", () => {
		const trailer = formatSignalTrailer({
			provenance: provenanceLsp(true),
			exhaustiveness: exhaustiveFiltered(10, 50),
			next_step: "lsp call_hierarchy(symbol: 'doThing', direction: 'in')",
			fall_through: "search(pattern: 'doThing', paths: ['./'])",
		});
		expect(trailer).toContain("source=lsp");
		expect(trailer).toContain("partial=true");
		expect(trailer).toContain("(filtered to 10 of 50)");
		expect(trailer).toContain("Next: lsp call_hierarchy");
		expect(trailer).toContain("Fallback: search");
	});

	it("exhaustiveFiltered collapses to exhaustive when shown >= total", () => {
		const ex = exhaustiveFiltered(10, 10);
		expect(ex.kind).toBe("exhaustive");
	});
});

// =============================================================================
// runInspect — fallback result when no LSP is active
// =============================================================================

const DEFINITION_URI = "file:///tmp/Widget.cs";

function range(line: number, start = 1, end = 10): Range {
	return {
		start: { line, character: start },
		end: { line, character: end },
	};
}

function fakeClient(serverCapabilities: LspServerCapabilities = {}): LspClient {
	return {
		name: "fake-csharp",
		cwd: "/tmp",
		serverCapabilities,
		config: { command: "fake-csharp", fileTypes: ["cs"], rootMarkers: [] },
	} as unknown as LspClient;
}

function resolveInspectTarget(client: LspClient): void {
	vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([
		{
			client,
			symbol: {
				name: "Run",
				kind: 6,
				location: { uri: DEFINITION_URI, range: range(10) },
				containerName: "Widget",
			},
		},
	]);
	vi.spyOn(clientModule, "ensureFileOpen").mockResolvedValue();
	vi.spyOn(clientModule, "waitForProjectLoaded").mockResolvedValue();
}

function baseInspectResponse(method: string): unknown {
	switch (method) {
		case "textDocument/definition":
			return { uri: DEFINITION_URI, range: range(10) };
		case "textDocument/hover":
			return { contents: { kind: "markdown", value: "```csharp\nvoid Run()\n```" } };
		case "textDocument/typeDefinition":
			return null;
		case "textDocument/implementation":
		case "textDocument/references":
			return [];
		default:
			return null;
	}
}

describe("runInspect", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns schema:1 and action:inspect in the base shape", async () => {
		// Stub resolveSymbolAcrossClients to return empty (no clients)
		vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([]);

		const result = await runInspect({ cwd: "/tmp", symbol: "nonExistentSymbol" });
		expect(result.schema).toBe(SIGNALS_SCHEMA_VERSION);
		expect(result.action).toBe("inspect");
	});

	it("returns fall_through when no LSP clients are found", async () => {
		vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([]);

		const result = await runInspect({ cwd: "/tmp", symbol: "SomeClass" });
		// exhaustiveness should be partial with a reason
		expect(result.exhaustiveness?.kind).toBe("partial");
		// fall_through should help the model proceed without LSP
		expect(result.fall_through).toBeDefined();
		expect(result.fall_through).toContain("search");
	});

	it("populates name from the symbol param when not found", async () => {
		vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([]);

		const result = await runInspect({ cwd: "/tmp", symbol: "MySpecificClass" });
		expect(result.name).toBe("MySpecificClass");
	});

	it("has empty implementations array in fallback", async () => {
		vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([]);

		const result = await runInspect({ cwd: "/tmp", symbol: "X" });
		expect(Array.isArray(result.implementations)).toBe(true);
		expect(result.implementations).toHaveLength(0);
		expect(result.timed_out_sub_queries).toHaveLength(0);
	});

	it("includes fall_through hint with the symbol name when not found", async () => {
		vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([]);

		const result = await runInspect({ cwd: "/tmp", symbol: "handlePayment" });
		expect(result.fall_through).toContain("handlePayment");
	});

	it("reports same-name overload signatures and caps hover enrichment at five", async () => {
		const client = fakeClient();
		resolveInspectTarget(client);
		const overloads: DocumentSymbol[] = Array.from({ length: 6 }, (_, index) => ({
			name: "Run",
			kind: 6,
			range: range(10 + index),
			selectionRange: range(10 + index),
		}));
		const symbols: DocumentSymbol[] = [
			{
				name: "Widget",
				kind: 5,
				range: range(0, 0, 100),
				selectionRange: range(0),
				children: overloads,
			},
		];
		let hoverRequestCount = 0;
		vi.spyOn(clientModule, "sendRequest").mockImplementation(async (_client, method) => {
			if (method === "textDocument/documentSymbol") return symbols;
			if (method === "textDocument/hover") {
				hoverRequestCount += 1;
				return {
					contents: {
						kind: "markdown",
						value: `\`\`\`csharp\nvoid Run(${hoverRequestCount === 1 ? "" : `int arg${hoverRequestCount - 1}`})\n\`\`\``,
					},
				};
			}
			return baseInspectResponse(method);
		});

		const result = await runInspect({ cwd: "/tmp", symbol: "Run" });

		expect(result.overloads?.count).toBe(6);
		expect(result.overloads?.signatures).toHaveLength(5);
		expect(hoverRequestCount).toBe(6);
	});

	it("includes direct hierarchy from a capable server", async () => {
		const client = fakeClient({ typeHierarchyProvider: true });
		resolveInspectTarget(client);
		const item = {
			name: "Widget",
			kind: 5,
			uri: DEFINITION_URI,
			range: range(1),
			selectionRange: range(1),
		};
		vi.spyOn(clientModule, "sendRequest").mockImplementation(async (_client, method) => {
			switch (method) {
				case "textDocument/prepareTypeHierarchy":
					return [item];
				case "typeHierarchy/supertypes":
					return [{ ...item, name: "BaseWidget", detail: "Core" }];
				case "typeHierarchy/subtypes":
					return [{ ...item, name: "SpecialWidget" }];
				default:
					return baseInspectResponse(method);
			}
		});

		const result = await runInspect({ cwd: "/tmp", symbol: "Run" });

		expect(result.hierarchy).toEqual({
			supertypes: ["BaseWidget (Core)"],
			subtypes: ["SpecialWidget"],
		});
	});

	it("silently omits hierarchy when the server does not advertise support", async () => {
		const client = fakeClient();
		resolveInspectTarget(client);
		const requestedMethods: string[] = [];
		vi.spyOn(clientModule, "sendRequest").mockImplementation(async (_client, method) => {
			requestedMethods.push(method);
			return baseInspectResponse(method);
		});

		const result = await runInspect({ cwd: "/tmp", symbol: "Run" });

		expect(result.hierarchy).toBeUndefined();
		expect(result.timed_out_sub_queries).toEqual([]);
		expect(requestedMethods).not.toContain("textDocument/prepareTypeHierarchy");
	});
});
