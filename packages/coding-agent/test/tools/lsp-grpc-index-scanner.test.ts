import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getGrpcIndex } from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/index-scanner";
import { clearAllForTest, invalidateForFile } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-grpc-scanner-"));
	clearAllForTest();
});

afterEach(async () => {
	clearAllForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeProto(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, body, "utf8");
}

describe("getGrpcIndex — enumeration and keying", () => {
	it("scans .proto files in the workspace and keys services / messages / enums", async () => {
		await writeProto(
			"protos/payments.proto",
			[
				`syntax = "proto3";`,
				`package cloud.eftpos;`,
				`message TxRequest { string id = 1; }`,
				`enum TxStatus { OK = 0; FAIL = 1; }`,
				`service PaymentService {`,
				`  rpc ProcessTransaction(TxRequest) returns (TxRequest);`,
				`}`,
			].join("\n"),
		);
		const index = await getGrpcIndex(cwd, undefined);
		expect(index.stats.filesScanned).toBe(1);
		expect(index.stats.services).toBe(1);
		expect(index.stats.messages).toBe(1);
		expect(index.stats.enums).toBe(1);
		expect(index.byFqn.has("cloud.eftpos.PaymentService")).toBe(true);
		expect(index.byFqn.has("cloud.eftpos.TxRequest")).toBe(true);
		expect(index.byFqn.has("cloud.eftpos.TxStatus")).toBe(true);
		expect(index.byShortName.get("PaymentService")?.length).toBe(1);
		expect(index.byShortName.get("TxRequest")?.length).toBe(1);
		expect(index.byShortName.get("TxStatus")?.length).toBe(1);
	});

	it("keys ambiguous short names across packages", async () => {
		await writeProto(
			"a/cfg.proto",
			[
				`syntax = "proto3";`,
				`package a;`,
				`service Cfg { rpc Ping(Empty) returns (Empty); }`,
				`message Empty {}`,
			].join("\n"),
		);
		await writeProto(
			"b/cfg.proto",
			[
				`syntax = "proto3";`,
				`package b;`,
				`service Cfg { rpc Ping(Empty) returns (Empty); }`,
				`message Empty {}`,
			].join("\n"),
		);
		const index = await getGrpcIndex(cwd, undefined);
		expect(index.byShortName.get("Cfg")?.length).toBe(2);
		expect(index.byFqn.has("a.Cfg")).toBe(true);
		expect(index.byFqn.has("b.Cfg")).toBe(true);
	});

	it("returns an empty index when no .proto files are present", async () => {
		const index = await getGrpcIndex(cwd, undefined);
		expect(index.stats.filesScanned).toBe(0);
		expect(index.stats.services).toBe(0);
		expect(index.entries.length).toBe(0);
	});
});

describe("getGrpcIndex — scope override (.omp/scope.yaml)", () => {
	it("scans the whole workspace gitignore-aware when no scope.yaml is present", async () => {
		await writeProto(
			"alpha/svc.proto",
			[`syntax = "proto3";`, `package alpha;`, `service Alpha { rpc Ping(M) returns (M); }`, `message M {}`].join(
				"\n",
			),
		);
		await writeProto(
			"beta/svc.proto",
			[`syntax = "proto3";`, `package beta;`, `service Beta { rpc Ping(M) returns (M); }`, `message M {}`].join(
				"\n",
			),
		);
		const index = await getGrpcIndex(cwd, undefined);
		expect(index.byFqn.has("alpha.Alpha")).toBe(true);
		expect(index.byFqn.has("beta.Beta")).toBe(true);
	});

	it("respects indexedRoots in .omp/scope.yaml", async () => {
		await writeProto(
			"alpha/svc.proto",
			[`syntax = "proto3";`, `package alpha;`, `service Alpha { rpc Ping(M) returns (M); }`, `message M {}`].join(
				"\n",
			),
		);
		await writeProto(
			"beta/svc.proto",
			[`syntax = "proto3";`, `package beta;`, `service Beta { rpc Ping(M) returns (M); }`, `message M {}`].join(
				"\n",
			),
		);
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await fs.writeFile(path.join(cwd, ".omp", "scope.yaml"), `indexedRoots:\n  - alpha\n`, "utf8");
		const index = await getGrpcIndex(cwd, undefined);
		expect(index.byFqn.has("alpha.Alpha")).toBe(true);
		expect(index.byFqn.has("beta.Beta")).toBe(false);
	});

	it("respects skipRoots in .omp/scope.yaml", async () => {
		await writeProto(
			"alpha/svc.proto",
			[`syntax = "proto3";`, `package alpha;`, `service Alpha { rpc Ping(M) returns (M); }`, `message M {}`].join(
				"\n",
			),
		);
		await writeProto(
			"vendored/svc.proto",
			[`syntax = "proto3";`, `package vendored;`, `service V { rpc Ping(M) returns (M); }`, `message M {}`].join(
				"\n",
			),
		);
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await fs.writeFile(path.join(cwd, ".omp", "scope.yaml"), `skipRoots:\n  - vendored\n`, "utf8");
		const index = await getGrpcIndex(cwd, undefined);
		expect(index.byFqn.has("alpha.Alpha")).toBe(true);
		expect(index.byFqn.has("vendored.V")).toBe(false);
	});
});

describe("getGrpcIndex — cache + writethrough invalidation", () => {
	it("returns the same cached object across calls until invalidation", async () => {
		await writeProto(
			"a.proto",
			[`syntax = "proto3";`, `package x;`, `service S { rpc Ping(M) returns (M); }`, `message M {}`].join("\n"),
		);
		const first = await getGrpcIndex(cwd, undefined);
		const second = await getGrpcIndex(cwd, undefined);
		expect(second).toBe(first);
	});

	it("invalidateForFile drops the cache for `.proto` writethrough", async () => {
		await writeProto(
			"a.proto",
			[`syntax = "proto3";`, `package x;`, `service S { rpc Ping(M) returns (M); }`, `message M {}`].join("\n"),
		);
		const first = await getGrpcIndex(cwd, undefined);
		invalidateForFile(cwd, path.join(cwd, "a.proto"));
		const second = await getGrpcIndex(cwd, undefined);
		expect(second).not.toBe(first);
		expect(second.byFqn.has("x.S")).toBe(true);
	});

	it("invalidateForFile leaves the cache intact for non-proto writes", async () => {
		await writeProto(
			"a.proto",
			[`syntax = "proto3";`, `package x;`, `service S { rpc Ping(M) returns (M); }`, `message M {}`].join("\n"),
		);
		const first = await getGrpcIndex(cwd, undefined);
		invalidateForFile(cwd, path.join(cwd, "README.md"));
		const second = await getGrpcIndex(cwd, undefined);
		expect(second).toBe(first);
	});
});
