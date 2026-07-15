import { afterEach, describe, expect, it, vi } from "bun:test";
import * as clientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as symbolResolverModule from "@oh-my-pi/pi-coding-agent/lsp/symbol-resolver";
import { formatTypeHierarchyResult, runTypeHierarchy } from "@oh-my-pi/pi-coding-agent/lsp/type-hierarchy";
import type { LspClient, LspServerCapabilities, Range, TypeHierarchyItem } from "@oh-my-pi/pi-coding-agent/lsp/types";

function range(line: number): Range {
	return {
		start: { line, character: 0 },
		end: { line, character: 4 },
	};
}

function hierarchyItem(name: string, file: string, line: number): TypeHierarchyItem {
	return {
		name,
		kind: 5,
		uri: `file:///workspace/${file}`,
		range: range(line),
		selectionRange: range(line),
	};
}

function fakeClient(name: string, capabilities: LspServerCapabilities): LspClient {
	const client = {
		name,
		cwd: "/workspace",
		config: { command: name, fileTypes: [".cs"], rootMarkers: [] },
		status: "ready",
		serverCapabilities: capabilities,
		openFiles: new Map(),
		diagnostics: new Map(),
		pendingRequests: new Map(),
		activeProgressTokens: new Set(),
	} as unknown as LspClient;
	return client;
}

function installResolvedTarget(client: LspClient): void {
	vi.spyOn(clientModule, "ensureFileOpen").mockResolvedValue(undefined);
	vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([
		{
			client,
			symbol: {
				name: "Widget",
				kind: 5,
				location: { uri: "file:///workspace/Widget.cs", range: range(0) },
			},
		},
	]);
}

function requestItemName(params: unknown): string {
	if (!params || typeof params !== "object" || !("item" in params)) return "";
	const item = params.item;
	if (!item || typeof item !== "object" || !("name" in item)) return "";
	return typeof item.name === "string" ? item.name : "";
}

describe("runTypeHierarchy", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("walks super, sub, and both directions with an exact depth bound", async () => {
		const client = fakeClient("clangd", { typeHierarchyProvider: true });
		installResolvedTarget(client);
		const root = hierarchyItem("Widget", "Widget.cs", 0);
		const base = hierarchyItem("BaseWidget", "BaseWidget.cs", 4);
		const object = hierarchyItem("Object", "Object.cs", 8);
		const derived = hierarchyItem("DerivedWidget", "DerivedWidget.cs", 12);
		const leaf = hierarchyItem("LeafWidget", "LeafWidget.cs", 16);
		const requestedMethods: string[] = [];
		vi.spyOn(clientModule, "sendRequest").mockImplementation(async (_client, method, params) => {
			requestedMethods.push(method);
			if (method === "textDocument/prepareTypeHierarchy") return [root];
			const itemName = requestItemName(params);
			if (method === "typeHierarchy/supertypes") {
				if (itemName === "Widget") return [base];
				if (itemName === "BaseWidget") return [object];
				return [];
			}
			if (method === "typeHierarchy/subtypes") {
				if (itemName === "Widget") return [derived];
				if (itemName === "DerivedWidget") return [leaf];
				return [];
			}
			return null;
		});

		const shallowSuper = await runTypeHierarchy({
			cwd: "/workspace",
			symbol: "Widget",
			direction: "super",
			depth: 1,
		});
		expect(shallowSuper.roots[0]?.supertypes[0]?.name).toBe("BaseWidget");
		expect(shallowSuper.roots[0]?.supertypes[0]?.children).toEqual([]);
		expect(shallowSuper.roots[0]?.subtypes).toEqual([]);

		const sub = await runTypeHierarchy({
			cwd: "/workspace",
			symbol: "Widget",
			direction: "sub",
			depth: 2,
		});
		expect(sub.roots[0]?.subtypes[0]?.name).toBe("DerivedWidget");
		expect(sub.roots[0]?.subtypes[0]?.children[0]?.name).toBe("LeafWidget");
		expect(sub.roots[0]?.supertypes).toEqual([]);

		const both = await runTypeHierarchy({ cwd: "/workspace", symbol: "Widget", depth: 2 });
		expect(both.direction).toBe("both");
		expect(both.roots[0]?.supertypes[0]?.children[0]?.name).toBe("Object");
		expect(both.roots[0]?.subtypes[0]?.children[0]?.name).toBe("LeafWidget");
		const clamped = await runTypeHierarchy({ cwd: "/workspace", symbol: "Widget", depth: 99 });
		expect(clamped.depth).toBe(5);
		const output = formatTypeHierarchyResult(both);
		expect(output).toContain("Widget — Widget.cs:1");
		expect(output).toContain("    BaseWidget — BaseWidget.cs:5");
		expect(output).toContain("      Object — Object.cs:9");
		expect(output).toContain("source=lsp");
		expect(requestedMethods).toContain("typeHierarchy/supertypes");
		expect(requestedMethods).toContain("typeHierarchy/subtypes");
	});

	it("names the unsupported target server and currently active supporters", async () => {
		const roslyn = fakeClient("roslyn-language-server", { referencesProvider: true });
		const clangd = fakeClient("clangd", { typeHierarchyProvider: true });
		installResolvedTarget(roslyn);
		vi.spyOn(clientModule, "getAllLspClients").mockReturnValue([roslyn, clangd]);

		const result = await runTypeHierarchy({ cwd: "/workspace", symbol: "Widget" });
		const output = formatTypeHierarchyResult(result);

		expect(result.error).toContain('server "roslyn-language-server"');
		expect(result.error).toContain("does not advertise typeHierarchyProvider");
		expect(result.error).toContain("Active servers supporting typeHierarchy: clangd");
		expect(output).toContain("Error:");
		expect(output).toContain("clangd");
	});
});
