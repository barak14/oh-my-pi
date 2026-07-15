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
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-grpc-protocol-"));
	clearAllForTest();
});

afterEach(async () => {
	vi.restoreAllMocks();
	clearAllForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeProto(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, body, "utf8");
}

function makeClient(name: string, fileTypes: string[]): LspClient {
	return { name, config: { command: name, fileTypes } } as unknown as LspClient;
}

interface MockHit {
	language: "java" | "kotlin" | "cpp" | "ts";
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
	clientsByLang: Partial<Record<"java" | "kotlin" | "cpp" | "typescript", LspClient | null>>;
	symbol?: SymbolHandler;
	implementation?: ImplHandler;
	references?: RefsHandler;
}

function installMocks(opts: InstallOpts): void {
	const langMap = opts.clientsByLang;
	const allClients = new Set<LspClient>();
	for (const c of Object.values(langMap)) if (c) allClients.add(c);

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

const PAYMENTS_PROTO = [
	`syntax = "proto3";`,
	`package cloud.eftpos;`,
	`message TxRequest { string id = 1; }`,
	`message TxResponse { string status = 1; }`,
	`enum TxStatus { OK = 0; FAIL = 1; }`,
	`service PaymentService {`,
	`  rpc ProcessTransaction(TxRequest) returns (TxResponse);`,
	`  rpc StreamUpdates(TxRequest) returns (stream TxResponse);`,
	`  rpc PushBatch(stream TxRequest) returns (TxResponse);`,
	`  rpc BidiSync(stream TxRequest) returns (stream TxResponse);`,
	`}`,
].join("\n");

// ---------------------------------------------------------------------------
// declaration
// ---------------------------------------------------------------------------

describe("runProtocol grpc declaration", () => {
	it("locates a service by FQN with method list and stub catalog", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const r = await runProtocol(
			{ name: "grpc", mode: "declaration", target: "cloud.eftpos.PaymentService" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("service: cloud.eftpos.PaymentService");
		expect(r.output).toContain("protos/payments.proto:6:");
		expect(r.output).toContain("methods: 4");
		expect(r.output).toContain("rpc ProcessTransaction(TxRequest) returns (TxResponse)");
		expect(r.output).toContain("rpc StreamUpdates(TxRequest) returns (TxResponse) (server-stream)");
		expect(r.output).toContain("rpc PushBatch(TxRequest) returns (TxResponse) (client-stream)");
		expect(r.output).toContain("rpc BidiSync(TxRequest) returns (TxResponse) (bidi-stream)");
		// 11-stub catalog (java/kotlin/cpp/ts)
		expect(r.output).toContain("PaymentServiceGrpc.PaymentServiceImplBase");
		expect(r.output).toContain("PaymentServiceGrpcKt.PaymentServiceCoroutineImplBase");
		expect(r.output).toContain("cloud::eftpos::PaymentService::Service");
		expect(r.output).toContain("PaymentServiceClient");
	});

	it("locates a multi-method service via short name when unambiguous", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const r = await runProtocol({ name: "grpc", mode: "declaration", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("service: cloud.eftpos.PaymentService");
		expect(r.output).toContain("methods: 4");
	});

	it("locates a message declaration", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const r = await runProtocol({ name: "grpc", mode: "declaration", target: "cloud.eftpos.TxRequest" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("message: cloud.eftpos.TxRequest");
		expect(r.output).toContain("protos/payments.proto:3:");
	});

	it("locates an enum declaration", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const r = await runProtocol({ name: "grpc", mode: "declaration", target: "cloud.eftpos.TxStatus" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("enum: cloud.eftpos.TxStatus");
	});

	it("reports ambiguity when the short name matches multiple packages", async () => {
		await writeProto(
			"a/cfg.proto",
			[`syntax = "proto3";`, `package a;`, `message E {}`, `service Cfg { rpc Ping(E) returns (E); }`].join("\n"),
		);
		await writeProto(
			"b/cfg.proto",
			[`syntax = "proto3";`, `package b;`, `message E {}`, `service Cfg { rpc Ping(E) returns (E); }`].join("\n"),
		);
		const r = await runProtocol({ name: "grpc", mode: "declaration", target: "Cfg" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("Ambiguous gRPC name");
		expect(r.output).toContain("a.Cfg");
		expect(r.output).toContain("b.Cfg");
	});

	it("reports an actionable miss when the index is empty", async () => {
		const r = await runProtocol({ name: "grpc", mode: "declaration", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("No proto service, message, or enum named 'PaymentService'");
		expect(r.output).toContain("gRPC index is empty");
	});
});

// ---------------------------------------------------------------------------
// implementations
// ---------------------------------------------------------------------------

describe("runProtocol grpc implementations", () => {
	it("falls through to the version-aware compdb recipe when no LSPs are active", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		installMocks({ clientsByLang: {} });
		const r = await runProtocol({ name: "grpc", mode: "implementations", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("No language server is active");
		expect(r.output).toContain("PaymentServiceImplBase");
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
	});

	it("falls through with the recipe when LSPs are up but no stubs are indexed", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: () => [],
		});
		const r = await runProtocol({ name: "grpc", mode: "implementations", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("none of its generated stub classes were found");
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
	});

	it("returns server-side impls for a single-language hit", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: q => {
				if (q === "PaymentServiceImplBase") {
					return [
						mockSymbolHit(
							"java",
							"PaymentServiceImplBase",
							"cloud.eftpos.PaymentServiceGrpc",
							"gen/PaymentServiceGrpc.java",
							100,
						),
					];
				}
				return [];
			},
			implementation: uri => {
				if (uri.endsWith("PaymentServiceGrpc.java")) {
					return [{ uri: fileToUri(path.join(cwd, "src/PaymentServiceImpl.java")), line: 20 }];
				}
				return [];
			},
		});
		const r = await runProtocol({ name: "grpc", mode: "implementations", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("implementations of `cloud.eftpos.PaymentService`");
		expect(r.output).toContain("src/PaymentServiceImpl.java:21:1");
		expect(r.output).toContain("via JavaImplBase/java");
	});

	it("classifies multi-language hits to the correct stubs", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const java = makeClient("jdtls", [".java"]);
		const cpp = makeClient("clangd", [".cpp", ".h"]);
		installMocks({
			clientsByLang: { java, cpp },
			symbol: q => {
				if (q === "PaymentServiceImplBase") {
					return [
						mockSymbolHit(
							"java",
							"PaymentServiceImplBase",
							"cloud.eftpos.PaymentServiceGrpc",
							"gen/PaymentServiceGrpc.java",
							100,
						),
					];
				}
				if (q === "Service") {
					return [mockSymbolHit("cpp", "Service", "cloud::eftpos::PaymentService", "gen/payments.grpc.pb.h", 50)];
				}
				return [];
			},
			implementation: uri => {
				if (uri.includes(".java")) return [{ uri: fileToUri(path.join(cwd, "src/PaymentImpl.java")), line: 10 }];
				if (uri.includes(".h")) return [{ uri: fileToUri(path.join(cwd, "src/PaymentImpl.cc")), line: 30 }];
				return [];
			},
		});
		const r = await runProtocol({ name: "grpc", mode: "implementations", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("via JavaImplBase/java");
		expect(r.output).toContain("via CppService/cpp");
		expect(r.output).toContain("src/PaymentImpl.java:11:1");
		expect(r.output).toContain("src/PaymentImpl.cc:31:1");
	});
});

// ---------------------------------------------------------------------------
// callSites
// ---------------------------------------------------------------------------

describe("runProtocol grpc callSites", () => {
	it("dedupes by uri:line across multiple decl sites (PascalCase)", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: q => {
				if (q === "ProcessTransaction") {
					return [
						mockSymbolHit(
							"java",
							"ProcessTransaction",
							"cloud.eftpos.PaymentServiceGrpc.PaymentServiceImplBase",
							"gen/PaymentServiceGrpc.java",
							110,
						),
						mockSymbolHit(
							"java",
							"ProcessTransaction",
							"cloud.eftpos.PaymentServiceGrpc.PaymentServiceBlockingStub",
							"gen/PaymentServiceGrpc.java",
							200,
						),
					];
				}
				if (q === "processTransaction") {
					return [
						mockSymbolHit(
							"java",
							"processTransaction",
							"cloud.eftpos.PaymentServiceGrpc.PaymentServiceBlockingStub",
							"gen/PaymentServiceGrpc.java",
							200,
						),
					];
				}
				return [];
			},
			references: () => [
				{ uri: fileToUri(path.join(cwd, "src/Caller.java")), line: 50, col: 4 },
				{ uri: fileToUri(path.join(cwd, "src/Caller.java")), line: 50, col: 28 }, // arg-position duplicate
				{ uri: fileToUri(path.join(cwd, "src/Other.java")), line: 99 },
			],
		});
		const r = await runProtocol(
			{ name: "grpc", mode: "callSites", target: "PaymentService", method: "ProcessTransaction" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("call sites of `cloud.eftpos.PaymentService.ProcessTransaction`");
		expect(r.output).toContain("src/Caller.java:51:");
		expect(r.output).toContain("src/Other.java:100:");
		// One Caller.java line, one Other.java line — dedupe by uri:line.
		const lines = r.output.split("\n").filter(l => l.includes("src/Caller.java"));
		expect(lines.length).toBe(1);
	});

	it("matches the lowerCamelCase client form when PascalCase has no hits", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const kotlin = makeClient("kotlin-lsp", [".kt"]);
		installMocks({
			clientsByLang: { kotlin },
			symbol: q => {
				if (q === "processTransaction") {
					return [
						mockSymbolHit(
							"kotlin",
							"processTransaction",
							"cloud.eftpos.PaymentServiceGrpcKt.PaymentServiceCoroutineStub",
							"gen/PaymentServiceGrpcKt.kt",
							80,
						),
					];
				}
				return [];
			},
			references: () => [{ uri: fileToUri(path.join(cwd, "src/Client.kt")), line: 40 }],
		});
		const r = await runProtocol(
			{ name: "grpc", mode: "callSites", target: "PaymentService", method: "ProcessTransaction" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("src/Client.kt:41:");
	});

	it("rejects unknown method names with the known-methods list", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const r = await runProtocol(
			{ name: "grpc", mode: "callSites", target: "PaymentService", method: "FrobnicateMaybe" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("RPC method 'FrobnicateMaybe' is not declared");
		expect(r.output).toContain("Known methods: ProcessTransaction, StreamUpdates, PushBatch, BidiSync");
	});

	it("rejects targets that aren't services", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const r = await runProtocol(
			{ name: "grpc", mode: "callSites", target: "TxRequest", method: "ProcessTransaction" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("'cloud.eftpos.TxRequest' is a message, not a service");
	});

	it("falls through with recipe when no decl sites are found in the workspace symbol index", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const java = makeClient("jdtls", [".java"]);
		installMocks({
			clientsByLang: { java },
			symbol: () => [],
		});
		const r = await runProtocol(
			{ name: "grpc", mode: "callSites", target: "PaymentService", method: "ProcessTransaction" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("no client-side decl sites were found");
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
	});
});

// ---------------------------------------------------------------------------
// consumers
// ---------------------------------------------------------------------------

describe("runProtocol grpc consumers", () => {
	function defaultConsumerMocks(): InstallOpts {
		return {
			clientsByLang: { java: makeClient("jdtls", [".java"]) },
			symbol: q => {
				if (q === "PaymentServiceImplBase") {
					return [
						mockSymbolHit(
							"java",
							"PaymentServiceImplBase",
							"cloud.eftpos.PaymentServiceGrpc",
							"gen/PaymentServiceGrpc.java",
							100,
						),
					];
				}
				if (q === "ProcessTransaction" || q === "processTransaction") {
					return [
						mockSymbolHit(
							"java",
							"ProcessTransaction",
							"cloud.eftpos.PaymentServiceGrpc.PaymentServiceBlockingStub",
							"gen/PaymentServiceGrpc.java",
							200,
						),
					];
				}
				if (q === "StreamUpdates" || q === "streamUpdates") {
					return [
						mockSymbolHit(
							"java",
							"StreamUpdates",
							"cloud.eftpos.PaymentServiceGrpc.PaymentServiceBlockingStub",
							"gen/PaymentServiceGrpc.java",
							210,
						),
					];
				}
				return [];
			},
			implementation: () => [{ uri: fileToUri(path.join(cwd, "src/PaymentServer.java")), line: 5 }],
			references: (_uri, line) => {
				if (line === 200) return [{ uri: fileToUri(path.join(cwd, "src/Caller.java")), line: 50 }];
				if (line === 210) return [{ uri: fileToUri(path.join(cwd, "src/Streamer.java")), line: 60 }];
				return [];
			},
		};
	}

	it("renders a full audit (server impls + per-RPC client callers)", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		installMocks(defaultConsumerMocks());
		const r = await runProtocol({ name: "grpc", mode: "consumers", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("consumers of `cloud.eftpos.PaymentService`");
		expect(r.output).toContain("server implementations");
		expect(r.output).toContain("src/PaymentServer.java:6:");
		expect(r.output).toContain("ProcessTransaction — 1 call");
		expect(r.output).toContain("src/Caller.java:51:");
		expect(r.output).toContain("StreamUpdates — 1 call");
		// PushBatch + BidiSync have no callers — surface as deprecation candidates.
		expect(r.output).toContain("RPCs with no callers (deprecation candidates)");
		expect(r.output).toContain("PushBatch");
		expect(r.output).toContain("BidiSync");
	});

	it("respects a method-list filter", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		installMocks(defaultConsumerMocks());
		const r = await runProtocol(
			{ name: "grpc", mode: "consumers", target: "PaymentService", methods: ["ProcessTransaction"] },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("filtered to 1 RPC");
		expect(r.output).toContain("ProcessTransaction — 1 call");
		// Filter mode suppresses the deprecation block.
		expect(r.output).not.toContain("deprecation candidates");
		// Other RPCs not surfaced.
		expect(r.output).not.toContain("StreamUpdates");
	});

	it("rejects unknown methods in the filter before any LSP fan-out", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		// No mocks installed — should never reach the LSP fan-out.
		const r = await runProtocol(
			{ name: "grpc", mode: "consumers", target: "PaymentService", methods: ["NoSuchRpc", "ProcessTransaction"] },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("Unknown RPC method(s) on cloud.eftpos.PaymentService: NoSuchRpc");
		expect(r.output).toContain("Known methods: ProcessTransaction, StreamUpdates, PushBatch, BidiSync");
	});

	it("renders RPCs with no callers as deprecation candidates only when filter is empty", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		installMocks({
			clientsByLang: { java: makeClient("jdtls", [".java"]) },
			symbol: q => {
				if (q === "PaymentServiceImplBase") {
					return [
						mockSymbolHit(
							"java",
							"PaymentServiceImplBase",
							"cloud.eftpos.PaymentServiceGrpc",
							"gen/PaymentServiceGrpc.java",
							100,
						),
					];
				}
				return [];
			},
			implementation: () => [],
			references: () => [],
		});
		const r = await runProtocol({ name: "grpc", mode: "consumers", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("deprecation candidates");
		expect(r.output).toContain("ProcessTransaction");
		expect(r.output).toContain("StreamUpdates");
		expect(r.output).toContain("PushBatch");
		expect(r.output).toContain("BidiSync");
	});
});

// ---------------------------------------------------------------------------
// input validation + dispatch
// ---------------------------------------------------------------------------

describe("runProtocol grpc input validation", () => {
	it("requires the name field", async () => {
		const r = await runProtocol({ name: "", mode: "declaration", target: "Foo" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("'name' is required");
		expect(r.output).toContain("grpc");
	});

	it("requires the mode field", async () => {
		const r = await runProtocol({ name: "grpc", mode: "", target: "Foo" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("'mode' is required");
	});

	it("requires the target field", async () => {
		const r = await runProtocol({ name: "grpc", mode: "declaration", target: "" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("'target' is required");
	});

	it("rejects unknown grpc modes with the four-mode list", async () => {
		const r = await runProtocol({ name: "grpc", mode: "make-coffee", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("unknown mode 'make-coffee'");
		expect(r.output).toContain("declaration");
		expect(r.output).toContain("implementations");
		expect(r.output).toContain("callSites");
		expect(r.output).toContain("consumers");
	});

	it("lists grpc as a known protocol", async () => {
		const r = await runProtocol({ name: "wat", mode: "declaration", target: "x" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("grpc");
	});

	it("requires the method field for callSites", async () => {
		await writeProto("protos/payments.proto", PAYMENTS_PROTO);
		const r = await runProtocol({ name: "grpc", mode: "callSites", target: "PaymentService" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("'method' is required for callSites");
	});
});
