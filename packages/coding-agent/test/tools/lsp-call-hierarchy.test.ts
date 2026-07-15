import { afterEach, describe, expect, it, vi } from "bun:test";
import { type CallHierarchyResult, runCallHierarchy } from "@oh-my-pi/pi-coding-agent/lsp/call-hierarchy";
import * as clientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import { runProtocol } from "@oh-my-pi/pi-coding-agent/lsp/protocol/protocol-dispatch";
import { renderResult } from "@oh-my-pi/pi-coding-agent/lsp/render";
import { SIGNALS_SCHEMA_VERSION } from "@oh-my-pi/pi-coding-agent/lsp/signals";
import * as symbolResolverModule from "@oh-my-pi/pi-coding-agent/lsp/symbol-resolver";
import type {
	CallHierarchyItem,
	Location,
	LspClient,
	LspServerCapabilities,
	Range,
} from "@oh-my-pi/pi-coding-agent/lsp/types";
import { getThemeByName } from "@oh-my-pi/pi-coding-agent/modes/theme/theme";

const testTheme = await getThemeByName("dark");

function range(line: number): Range {
	return {
		start: { line, character: 0 },
		end: { line, character: 4 },
	};
}

const ROOT_RANGE = range(0);

function hierarchyItem(name: string, file: string, line: number): CallHierarchyItem {
	return {
		name,
		kind: 12,
		uri: `file:///workspace/${file}`,
		range: range(line),
		selectionRange: range(line),
	};
}

function fakeClient(name: string, capabilities: LspServerCapabilities): LspClient {
	const client = {
		name,
		cwd: "/workspace",
		config: { command: name, fileTypes: [".ts"], rootMarkers: [] },
		status: "ready",
		serverCapabilities: capabilities,
		openFiles: new Map(),
		diagnostics: new Map(),
		pendingRequests: new Map(),
		activeProgressTokens: new Set(),
	} as unknown as LspClient;
	return client;
}

function installResolvedTarget(client: LspClient, name = "root"): void {
	vi.spyOn(clientModule, "ensureFileOpen").mockResolvedValue(undefined);
	vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([
		{
			client,
			symbol: {
				name,
				kind: 12,
				location: { uri: "file:///workspace/root.ts", range: ROOT_RANGE },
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

function requestUri(params: unknown): string {
	if (!params || typeof params !== "object" || !("textDocument" in params)) return "";
	const document = params.textDocument;
	if (!document || typeof document !== "object" || !("uri" in document)) return "";
	return typeof document.uri === "string" ? document.uri : "";
}

function renderedHierarchy(result: CallHierarchyResult): string {
	if (!testTheme) throw new Error("Expected dark test theme");
	const component = renderResult(
		{ content: [{ type: "text", text: JSON.stringify(result) }] },
		{ expanded: true, isPartial: false },
		testTheme,
	);
	return component.render(120).join("\n");
}

describe("runCallHierarchy", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("walks semantic incoming and outgoing calls through prepareCallHierarchy", async () => {
		const client = fakeClient("semantic-ts", { callHierarchyProvider: true });
		installResolvedTarget(client);
		const root = hierarchyItem("root", "root.ts", 0);
		const caller = hierarchyItem("caller", "caller.ts", 4);
		const callerParent = hierarchyItem("callerParent", "parent.ts", 8);
		const callee = hierarchyItem("callee", "callee.ts", 12);
		const calleeChild = hierarchyItem("calleeChild", "child.ts", 16);

		vi.spyOn(clientModule, "sendRequest").mockImplementation(async (_client, method, params) => {
			if (method === "textDocument/prepareCallHierarchy") return [root];
			const itemName = requestItemName(params);
			if (method === "callHierarchy/incomingCalls") {
				if (itemName === "root") return [{ from: caller, fromRanges: [range(5)] }];
				if (itemName === "caller") return [{ from: callerParent, fromRanges: [range(9)] }];
				return [];
			}
			if (method === "callHierarchy/outgoingCalls") {
				if (itemName === "root") return [{ to: callee, fromRanges: [range(1)] }];
				if (itemName === "callee") return [{ to: calleeChild, fromRanges: [range(13)] }];
				return [];
			}
			return null;
		});

		const incoming = await runCallHierarchy({ cwd: "/workspace", symbol: "root", direction: "in", depth: 2 });
		expect(incoming.action).toBe("call_hierarchy");
		expect(incoming.engine).toBe("semantic");
		expect(incoming.callers[0]?.name).toBe("caller");
		expect(incoming.callers[0]?.callers[0]?.name).toBe("callerParent");
		expect(renderedHierarchy(incoming)).toContain("engine: semantic");

		const outgoing = await runCallHierarchy({ cwd: "/workspace", symbol: "root", direction: "out", depth: 2 });
		expect(outgoing.callers[0]?.name).toBe("callee");
		expect(outgoing.callers[0]?.callers[0]?.name).toBe("calleeChild");
	});

	it("preserves the references-engine caller walk and marks mentions as approximate", async () => {
		const client = fakeClient("typescript-language-server", { referencesProvider: true });
		installResolvedTarget(client);
		const caller: Location = { uri: "file:///workspace/caller.ts", range: range(4) };
		const sibling: Location = { uri: "file:///workspace/sibling.ts", range: range(7) };
		const parent: Location = { uri: "file:///workspace/parent.ts", range: range(10) };
		vi.spyOn(clientModule, "sendRequest").mockImplementation(async (_client, method, params) => {
			if (method !== "textDocument/references") return null;
			const uri = requestUri(params);
			if (uri.endsWith("/root.ts")) return [caller, sibling];
			if (uri.endsWith("/caller.ts")) return [parent];
			return [];
		});

		const result = await runCallHierarchy({ cwd: "/workspace", symbol: "root", direction: "in", depth: 2 });

		expect(result.schema).toBe(SIGNALS_SCHEMA_VERSION);
		expect(result.action).toBe("call_hierarchy");
		expect(result.engine).toBe("references (calls approximated by mentions)");
		expect(result.callers.map(node => node.file)).toEqual(["caller.ts", "sibling.ts"]);
		expect(result.callers[0]?.callers[0]?.file).toBe("parent.ts");
		expect(result.total_sites).toBe(3);
		expect(renderedHierarchy(result)).toContain("engine: references (calls approximated by mentions)");
	});

	it("rejects outgoing walks on a named non-semantic server", async () => {
		const client = fakeClient("omnisharp", { referencesProvider: true });
		installResolvedTarget(client, "DoWork");

		const result = await runCallHierarchy({
			cwd: "/workspace",
			symbol: "DoWork",
			direction: "out",
		});

		expect(result.error).toContain('server "omnisharp"');
		expect(result.error).toContain("does not advertise callHierarchyProvider");
		expect(result.error).toContain("references only approximate incoming calls");
		expect(result.callers).toEqual([]);
	});

	it("keeps the previous depth defaults, clamps, and no-server partial signals", async () => {
		vi.spyOn(symbolResolverModule, "resolveSymbolAcrossClients").mockResolvedValue([]);

		const defaultDepth = await runCallHierarchy({ cwd: "/tmp", symbol: "targetFn" });
		const minimumDepth = await runCallHierarchy({ cwd: "/tmp", symbol: "targetFn", depth: 0 });
		const maximumDepth = await runCallHierarchy({ cwd: "/tmp", symbol: "targetFn", depth: 99 });

		expect(defaultDepth.depth).toBe(2);
		expect(minimumDepth.depth).toBe(1);
		expect(maximumDepth.depth).toBe(5);
		expect(defaultDepth.exhaustiveness?.kind).toBe("partial");
		expect(defaultDepth.fall_through).toContain("targetFn");
	});
});

describe("runProtocol signal trailers", () => {
	it("appends a signal trailer to successful JNI declaration results", async () => {
		const result = await runProtocol(
			{ name: "jni", mode: "declaration", target: "com.example.Foo.doThing" },
			{ cwd: "/tmp" },
		);
		expect(result.success).toBe(true);
		expect(result.output).toContain("[source=");
		expect(result.output).toContain("Next:");
	});

	it("points declaration results to implementations", async () => {
		const result = await runProtocol(
			{ name: "jni", mode: "declaration", target: "com.example.Foo.doThing" },
			{ cwd: "/tmp" },
		);
		expect(result.output).toContain("mode: 'implementations'");
		expect(result.output).toContain("target: 'com.example.Foo.doThing'");
	});

	it("points implementation results to inspect", async () => {
		const result = await runProtocol(
			{ name: "jni", mode: "implementations", target: "com.example.Foo.doThing" },
			{ cwd: "/tmp" },
		);
		expect(result.success).toBe(true);
		expect(result.output).toContain("lsp inspect");
	});

	it("does not append trailers to errors", async () => {
		const unknown = await runProtocol(
			{ name: "unknown_protocol", mode: "declaration", target: "Foo" },
			{ cwd: "/tmp" },
		);
		const missingMode = await runProtocol({ name: "jni", mode: "", target: "Foo" }, { cwd: "/tmp" });
		expect(unknown.success).toBe(false);
		expect(unknown.output).not.toContain("[source=");
		expect(missingMode.success).toBe(false);
		expect(missingMode.output).not.toContain("[source=");
	});

	it("uses index provenance for JNI declarations and LSP provenance for HIDL", async () => {
		const jni = await runProtocol(
			{ name: "jni", mode: "declaration", target: "com.example.Foo.doThing" },
			{ cwd: "/tmp" },
		);
		const hidl = await runProtocol(
			{ name: "hidl", mode: "declaration", target: "android.hardware.foo@1.0::IFoo" },
			{ cwd: "/tmp" },
		);
		expect(jni.output).toContain("source=index");
		expect(hidl.success).toBe(true);
		expect(hidl.output).toContain("source=lsp");
	});
});
