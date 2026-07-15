import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as clientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";
import { runProtocol } from "@oh-my-pi/pi-coding-agent/lsp/protocol/protocol-dispatch";
import type { LspClient, SymbolInformation } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-aidl-protocol-"));
	clearAllForTest();
});

afterEach(async () => {
	vi.restoreAllMocks();
	clearAllForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeAidl(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, body, "utf8");
}

function makeClient(name: string, fileTypes: string[]): LspClient {
	return { name, config: { command: name, fileTypes } } as unknown as LspClient;
}

interface MockHit {
	language: "java" | "cpp";
	name: string;
	container: string | undefined;
	uri: string;
	line: number;
	col: number;
}

function mockSymbolHit(
	language: MockHit["language"],
	name: string,
	container: string | undefined,
	file: string,
	line: number,
	col = 0,
): MockHit {
	return { language, name, container, uri: fileToUri(path.join(cwd, file)), line, col };
}

function toSymbolInfo(hit: MockHit): SymbolInformation {
	return {
		name: hit.name,
		kind: 5,
		location: {
			uri: hit.uri,
			range: {
				start: { line: hit.line, character: hit.col },
				end: { line: hit.line, character: hit.col + hit.name.length },
			},
		},
		containerName: hit.container,
	};
}

type SymbolHandler = (query: string, client: LspClient) => MockHit[];

type ImplHandler = (uri: string, line: number) => Array<{ uri: string; line: number; col?: number }>;

type RefsHandler = (uri: string, line: number) => Array<{ uri: string; line: number; col?: number }>;

interface InstallOpts {
	clientsByLang: Partial<Record<"java" | "cpp", LspClient | null>>;
	symbol?: SymbolHandler;
	implementation?: ImplHandler;
	references?: RefsHandler;
}

function installMocks(opts: InstallOpts): void {
	const langMap = opts.clientsByLang;
	vi.spyOn(clientModule, "getClientByLanguage").mockImplementation(lang => {
		const c = (langMap as Record<string, LspClient | null | undefined>)[lang];
		return c ? [c] : [];
	});
	vi.spyOn(clientModule, "getClientByLanguages").mockImplementation(langs => {
		const out: LspClient[] = [];
		const seen = new Set<LspClient>();
		for (const l of langs) {
			const c = (langMap as Record<string, LspClient | null | undefined>)[l];
			if (c && !seen.has(c)) {
				seen.add(c);
				out.push(c);
			}
		}
		return out;
	});

	vi.spyOn(clientModule, "sendRequest").mockImplementation(
		async (client: LspClient, method: string, params: unknown) => {
			if (method === "workspace/symbol") {
				const query = (params as { query: string }).query;
				const hits = opts.symbol?.(query, client) ?? [];
				return hits.map(toSymbolInfo);
			}
			if (method === "textDocument/implementation") {
				const p = params as { textDocument: { uri: string }; position: { line: number; character: number } };
				const out = opts.implementation?.(p.textDocument.uri, p.position.line) ?? [];
				return out.map(o => ({
					uri: o.uri,
					range: {
						start: { line: o.line, character: o.col ?? 0 },
						end: { line: o.line, character: (o.col ?? 0) + 1 },
					},
				}));
			}
			if (method === "textDocument/references") {
				const p = params as { textDocument: { uri: string }; position: { line: number; character: number } };
				const out = opts.references?.(p.textDocument.uri, p.position.line) ?? [];
				return out.map(o => ({
					uri: o.uri,
					range: {
						start: { line: o.line, character: o.col ?? 0 },
						end: { line: o.line, character: (o.col ?? 0) + 1 },
					},
				}));
			}
			return null;
		},
	);
}

const SVC_MGR = `
package android.os;
interface IServiceManager {
    void addService(String name);
    void getService(String name);
}
`;

const PARCEL = `
package android.os;
parcelable ParcelFileDescriptor;
`;

// ---------------------------------------------------------------------------
// declaration
// ---------------------------------------------------------------------------

describe("runProtocol aidl declaration", () => {
	it("locates an interface by FQN with method list and stub catalog", async () => {
		await writeAidl("aidl/android/os/IServiceManager.aidl", SVC_MGR);
		const r = await runProtocol({ name: "aidl", mode: "declaration", target: "android.os.IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("interface: android.os.IServiceManager");
		expect(r.output).toContain("aidl/android/os/IServiceManager.aidl:");
		expect(r.output).toContain("methods: 2");
		expect(r.output).toContain("addService");
		expect(r.output).toContain("getService");
		// 6-stub catalog
		expect(r.output).toContain("android.os.IServiceManager.Stub");
		expect(r.output).toContain("android.os.IServiceManager.Stub.Proxy");
		expect(r.output).toContain("android::os::BnServiceManager");
		expect(r.output).toContain("android::os::BpServiceManager");
		expect(r.output).toContain("aidl::android::os::BnServiceManager");
		expect(r.output).toContain("aidl::android::os::BpServiceManager");
	});

	it("locates an interface via short name when unambiguous", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const r = await runProtocol({ name: "aidl", mode: "declaration", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("interface: android.os.IServiceManager");
	});

	it("locates a parcelable forward-decl as a parcelable, not interface", async () => {
		await writeAidl("aidl/Parcel.aidl", PARCEL);
		const r = await runProtocol(
			{ name: "aidl", mode: "declaration", target: "android.os.ParcelFileDescriptor" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("parcelable: android.os.ParcelFileDescriptor");
		// Parcelable response should not include the implementations stub catalog.
		expect(r.output).not.toContain("Generated stub classes");
	});

	it("reports ambiguity when the short name matches multiple packages", async () => {
		await writeAidl("a/IDup.aidl", `package a; interface IDup { void p(); }`);
		await writeAidl("b/IDup.aidl", `package b; interface IDup { void p(); }`);
		const r = await runProtocol({ name: "aidl", mode: "declaration", target: "IDup" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("Ambiguous AIDL name");
		expect(r.output).toContain("a.IDup");
		expect(r.output).toContain("b.IDup");
	});

	it("reports an actionable miss when the index is empty", async () => {
		const r = await runProtocol({ name: "aidl", mode: "declaration", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("AIDL index is empty");
	});
});

// ---------------------------------------------------------------------------
// implementations
// ---------------------------------------------------------------------------

describe("runProtocol aidl implementations", () => {
	it("falls through to the version-aware compdb recipe when no LSPs are active (D-A3-4)", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		installMocks({ clientsByLang: {} });
		const r = await runProtocol({ name: "aidl", mode: "implementations", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("No language server is active");
		expect(r.output).toContain("BnServiceManager");
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
	});

	it("falls through with the recipe when LSPs are up but no stubs are indexed (D-A3-4)", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		installMocks({ clientsByLang: { java: makeClient("jdtls", [".java"]) }, symbol: () => [] });
		const r = await runProtocol({ name: "aidl", mode: "implementations", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("none of its generated stub classes were found");
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
	});

	it("returns server-side impls for a single-language hit (Java)", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: q => {
				if (q === "Stub") {
					return [mockSymbolHit("java", "Stub", "android.os.IServiceManager", "gen/IServiceManager.java", 100)];
				}
				return [];
			},
			implementation: uri => {
				if (uri.endsWith("IServiceManager.java")) {
					return [{ uri: fileToUri(path.join(cwd, "src/ServiceManagerImpl.java")), line: 20 }];
				}
				return [];
			},
		});
		const r = await runProtocol({ name: "aidl", mode: "implementations", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("implementations of `android.os.IServiceManager`");
		expect(r.output).toContain("src/ServiceManagerImpl.java:21:1");
		expect(r.output).toContain("via Stub/java");
	});

	it("classifies multi-language hits across java + cpp libbinder + cpp NDK", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const java = makeClient("jdtls", [".java"]);
		const cpp = makeClient("clangd", [".cpp", ".h"]);
		installMocks({
			clientsByLang: { java, cpp },
			symbol: (q, client) => {
				if (client === java && q === "Stub") {
					return [mockSymbolHit("java", "Stub", "android.os.IServiceManager", "gen/IServiceManager.java", 100)];
				}
				if (client === cpp && q === "BnServiceManager") {
					return [
						// libbinder hit
						mockSymbolHit("cpp", "BnServiceManager", "android::os", "gen/IServiceManager.h", 50),
						// NDK hit (different namespace)
						mockSymbolHit("cpp", "BnServiceManager", "aidl::android::os", "gen/aidl/IServiceManager.h", 60),
					];
				}
				return [];
			},
			implementation: uri => {
				if (uri.endsWith("IServiceManager.java")) {
					return [{ uri: fileToUri(path.join(cwd, "src/ServiceManagerImpl.java")), line: 10 }];
				}
				if (uri.includes("gen/aidl/")) {
					return [{ uri: fileToUri(path.join(cwd, "src/SmNdk.cpp")), line: 30 }];
				}
				if (uri.endsWith("gen/IServiceManager.h")) {
					return [{ uri: fileToUri(path.join(cwd, "src/SmCpp.cpp")), line: 40 }];
				}
				return [];
			},
		});
		const r = await runProtocol({ name: "aidl", mode: "implementations", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("via Stub/java");
		expect(r.output).toContain("via Bn/cpp");
		expect(r.output).toContain("via BnNdk/cpp-ndk");
		expect(r.output).toContain("src/ServiceManagerImpl.java:11:1");
		expect(r.output).toContain("src/SmCpp.cpp:41:1");
		expect(r.output).toContain("src/SmNdk.cpp:31:1");
	});

	it("narrows to a specific method's overrides when method is provided (D-A3-3)", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: q => {
				if (q === "Stub") {
					return [mockSymbolHit("java", "Stub", "android.os.IServiceManager", "gen/IServiceManager.java", 100)];
				}
				if (q === "addService") {
					// The method declaration on the Stub class.
					return [
						mockSymbolHit(
							"java",
							"addService",
							"android.os.IServiceManager.Stub",
							"gen/IServiceManager.java",
							200,
						),
					];
				}
				return [];
			},
			implementation: (_uri, line) => {
				if (line === 200) {
					// override of addService on the concrete impl
					return [{ uri: fileToUri(path.join(cwd, "src/ServiceManagerImpl.java")), line: 88 }];
				}
				return [];
			},
		});
		const r = await runProtocol(
			{ name: "aidl", mode: "implementations", target: "IServiceManager", method: "addService" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("implementations of `android.os.IServiceManager.addService`");
		expect(r.output).toContain("src/ServiceManagerImpl.java:89:1");
	});

	it("rejects an unknown method with the known-methods hint (D-A3-3 input validation)", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		installMocks({ clientsByLang: { java: makeClient("jdtls", [".java"]) } });
		const r = await runProtocol(
			{ name: "aidl", mode: "implementations", target: "IServiceManager", method: "neverHeard" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("Method 'neverHeard' is not declared");
		expect(r.output).toContain("Known methods: addService, getService");
	});

	it("emits 'matched stubs but no concrete impls' branch (D-A3-5)", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: q => {
				if (q === "Stub") {
					return [mockSymbolHit("java", "Stub", "android.os.IServiceManager", "gen/IServiceManager.java", 100)];
				}
				return [];
			},
			// Stubs found, but findImplementations returns nothing.
			implementation: () => [],
		});
		const r = await runProtocol({ name: "aidl", mode: "implementations", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("Found AIDL stub class(es)");
		expect(r.output).toContain("but no concrete impls");
		expect(r.output).toContain("matched stubs:");
		expect(r.output).toContain("IBinder::asInterface");
		expect(r.output).toContain("addService");
	});
});

// ---------------------------------------------------------------------------
// callSites
// ---------------------------------------------------------------------------

describe("runProtocol aidl callSites", () => {
	it("returns client-side callers for the named method, deduped by uri:line", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: q => {
				if (q === "addService") {
					return [
						// decl on Stub
						mockSymbolHit(
							"java",
							"addService",
							"android.os.IServiceManager.Stub",
							"gen/IServiceManager.java",
							110,
						),
						// decl on Proxy
						mockSymbolHit(
							"java",
							"addService",
							"android.os.IServiceManager.Stub.Proxy",
							"gen/IServiceManager.java",
							200,
						),
					];
				}
				return [];
			},
			references: () => [
				{ uri: fileToUri(path.join(cwd, "src/Caller.java")), line: 50, col: 4 },
				// Same line, different col — should dedupe.
				{ uri: fileToUri(path.join(cwd, "src/Caller.java")), line: 50, col: 28 },
				{ uri: fileToUri(path.join(cwd, "src/Other.java")), line: 99 },
			],
		});
		const r = await runProtocol(
			{ name: "aidl", mode: "callSites", target: "IServiceManager", method: "addService" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("call sites of `android.os.IServiceManager.addService`");
		expect(r.output).toContain("src/Caller.java:51:");
		expect(r.output).toContain("src/Other.java:100:");
		const callerLines = r.output.split("\n").filter(l => l.includes("src/Caller.java"));
		expect(callerLines.length).toBe(1);
	});

	it("rejects unknown method names with the known-methods list", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const r = await runProtocol(
			{ name: "aidl", mode: "callSites", target: "IServiceManager", method: "frobnicate" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("Method 'frobnicate' is not declared");
		expect(r.output).toContain("Known methods: addService, getService");
	});

	it("rejects parcelable targets", async () => {
		await writeAidl("aidl/Parcel.aidl", PARCEL);
		const r = await runProtocol(
			{ name: "aidl", mode: "callSites", target: "android.os.ParcelFileDescriptor", method: "anything" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("is a parcelable, not an interface");
	});

	it("falls through with recipe when no decl sites are found (D-A3-4)", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const java = makeClient("jdtls", [".java"]);
		installMocks({ clientsByLang: { java }, symbol: () => [] });
		const r = await runProtocol(
			{ name: "aidl", mode: "callSites", target: "IServiceManager", method: "addService" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("no client-side decl sites were found");
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
	});
});

// ---------------------------------------------------------------------------
// input validation + registry
// ---------------------------------------------------------------------------

describe("runProtocol aidl input validation", () => {
	it("rejects missing name", async () => {
		const r = await runProtocol({ name: "", mode: "declaration", target: "X" }, { cwd });
		expect(r.success).toBe(false);
	});

	it("rejects missing mode", async () => {
		const r = await runProtocol({ name: "aidl", mode: "", target: "X" }, { cwd });
		expect(r.success).toBe(false);
	});

	it("rejects an unknown aidl mode with the supported-modes list", async () => {
		const r = await runProtocol({ name: "aidl", mode: "consumers", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("unknown mode 'consumers'");
		expect(r.output).toContain("declaration");
		expect(r.output).toContain("implementations");
		expect(r.output).toContain("callSites");
	});

	it("rejects callSites missing method", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		const r = await runProtocol({ name: "aidl", mode: "callSites", target: "IServiceManager" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("'method' is required");
	});

	it("registry lists aidl as a known protocol family", async () => {
		const r = await runProtocol({ name: "bogus", mode: "x", target: "y" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("aidl");
	});
});
