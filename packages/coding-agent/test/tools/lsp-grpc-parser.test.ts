import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
	type ProtoEnumForward,
	type ProtoMessageForward,
	type ProtoService,
	parseProto,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/parser";

const FIXTURES = join(import.meta.dir, "../fixtures/grpc");

async function load(name: string): Promise<string> {
	return await Bun.file(join(FIXTURES, name)).text();
}

function getServices(decls: ReadonlyArray<{ kind: string }>): ProtoService[] {
	return decls.filter((d): d is ProtoService => d.kind === "service");
}

function getMessages(decls: ReadonlyArray<{ kind: string }>): ProtoMessageForward[] {
	return decls.filter((d): d is ProtoMessageForward => d.kind === "message-forward");
}

function getEnums(decls: ReadonlyArray<{ kind: string }>): ProtoEnumForward[] {
	return decls.filter((d): d is ProtoEnumForward => d.kind === "enum-forward");
}

describe("parseProto — syntax line", () => {
	it("recognises proto3", () => {
		const result = parseProto(`syntax = "proto3";\npackage p;`);
		expect(result.ok).toBe(true);
		expect(result.file.syntax).toBe("proto3");
	});

	it("recognises proto2", () => {
		const result = parseProto(`syntax = "proto2";\npackage p;`);
		expect(result.ok).toBe(true);
		expect(result.file.syntax).toBe("proto2");
	});

	it("defaults to 'unknown' when syntax is omitted", () => {
		const result = parseProto(`package p;`);
		expect(result.file.syntax).toBe("unknown");
	});
});

describe("parseProto — package", () => {
	it("captures a single-segment package name", () => {
		const result = parseProto(`package foo;`);
		expect(result.file.packageName).toBe("foo");
	});

	it("captures a multi-segment package name verbatim (foo.bar.baz)", () => {
		const result = parseProto(`package foo.bar.baz;`);
		expect(result.ok).toBe(true);
		expect(result.file.packageName).toBe("foo.bar.baz");
	});

	it("emits a no-package file with empty packageName", () => {
		const result = parseProto(`syntax = "proto3";\nservice S { rpc R(A) returns (B); }`);
		expect(result.ok).toBe(true);
		expect(result.file.packageName).toBe("");
		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.fqn).toBe("S");
	});
});

describe("parseProto — imports", () => {
	it("captures plain, public, and weak imports with their modifiers", () => {
		const src = `
			import "a.proto";
			import public "b.proto";
			import weak "c.proto";
		`;
		const result = parseProto(src);
		expect(result.ok).toBe(true);
		expect(result.file.imports).toEqual([
			{ path: "a.proto", modifier: null },
			{ path: "b.proto", modifier: "public" },
			{ path: "c.proto", modifier: "weak" },
		]);
	});
});

describe("parseProto — service shapes", () => {
	it("parses a service with no methods", () => {
		const result = parseProto(`package p;\nservice S {}`);
		expect(result.ok).toBe(true);
		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.name).toBe("S");
		expect(svc.fqn).toBe("p.S");
		expect(svc.methods).toEqual([]);
	});

	it("parses a service with multiple methods", () => {
		const src = `package p;
			service S {
				rpc A(Req) returns (Resp);
				rpc B(Req) returns (Resp);
				rpc C(Req) returns (Resp);
			}`;
		const result = parseProto(src);
		expect(result.ok).toBe(true);
		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.methods.map(m => m.name)).toEqual(["A", "B", "C"]);
	});
});

describe("parseProto — streaming flags (all four combos)", () => {
	const src = `package p;
		service S {
			rpc Unary(Req) returns (Resp);
			rpc ServerStream(Req) returns (stream Resp);
			rpc ClientStream(stream Req) returns (Resp);
			rpc BidiStream(stream Req) returns (stream Resp);
		}`;
	const result = parseProto(src);
	const svc = getServices(result.file.declarations)[0]!;

	it("flags neither side streaming for unary", () => {
		const m = svc.methods.find(m => m.name === "Unary")!;
		expect(m.clientStreaming).toBe(false);
		expect(m.serverStreaming).toBe(false);
	});

	it("flags server streaming only", () => {
		const m = svc.methods.find(m => m.name === "ServerStream")!;
		expect(m.clientStreaming).toBe(false);
		expect(m.serverStreaming).toBe(true);
	});

	it("flags client streaming only", () => {
		const m = svc.methods.find(m => m.name === "ClientStream")!;
		expect(m.clientStreaming).toBe(true);
		expect(m.serverStreaming).toBe(false);
	});

	it("flags bidi streaming on both sides", () => {
		const m = svc.methods.find(m => m.name === "BidiStream")!;
		expect(m.clientStreaming).toBe(true);
		expect(m.serverStreaming).toBe(true);
	});
});

describe("parseProto — message + enum forward-decls", () => {
	it("records messages with name, fqn, and line — body skipped", () => {
		const src = `package p;\n\nmessage Foo {\n  string a = 1;\n  int32 b = 2;\n}\n`;
		const result = parseProto(src);
		const msgs = getMessages(result.file.declarations);
		expect(msgs).toHaveLength(1);
		expect(msgs[0]!.name).toBe("Foo");
		expect(msgs[0]!.fqn).toBe("p.Foo");
		expect(msgs[0]!.line).toBe(3);
	});

	it("records enums with name, fqn, and line — body skipped", () => {
		const src = `package p;\n\nenum E {\n  A = 0;\n  B = 1;\n}\n`;
		const result = parseProto(src);
		const enums = getEnums(result.file.declarations);
		expect(enums).toHaveLength(1);
		expect(enums[0]!.name).toBe("E");
		expect(enums[0]!.fqn).toBe("p.E");
		expect(enums[0]!.line).toBe(3);
	});
});

describe("parseProto — comment stripping", () => {
	it("ignores // line comments", () => {
		const src = `// leading
			package p; // trailing
			// before service
			service S { rpc R(A) returns (B); } // after
		`;
		const result = parseProto(src);
		expect(result.ok).toBe(true);
		expect(result.file.packageName).toBe("p");
		expect(getServices(result.file.declarations)[0]!.name).toBe("S");
	});

	it("ignores /* block */ comments", () => {
		const src = `/* hi */ package p; /* multi
			line */ service S { /* x */ rpc R(A) returns (B); }`;
		const result = parseProto(src);
		expect(result.ok).toBe(true);
		expect(result.file.packageName).toBe("p");
		expect(getServices(result.file.declarations)[0]!.methods[0]!.name).toBe("R");
	});

	it("treats a `*/` inside a string literal as string content, not a comment end", () => {
		// Strings are tokenized before block-comment scanning kicks in (the
		// quote starts before any `/*`), so a string value containing the
		// literal sequence `*/` must NOT confuse the tokenizer.
		const src = `package p;\noption x = "foo */ bar";\nservice S { rpc R(A) returns (B); }`;
		const result = parseProto(src);
		expect(result.ok).toBe(true);
		expect(result.file.packageName).toBe("p");
		expect(getServices(result.file.declarations)[0]!.name).toBe("S");
	});
});

describe("parseProto — error recovery", () => {
	it("emits an error diagnostic when a service body is unterminated (does not throw)", () => {
		const src = `package p;\nservice S {\n  rpc R(A) returns (B);\n`;
		const result = parseProto(src);
		expect(result.ok).toBe(false);
		expect(result.file.diagnostics.some(d => d.severity === "error")).toBe(true);
		// Recovery still yielded the service + its method.
		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.methods.map(m => m.name)).toEqual(["R"]);
	});

	it("reports an error on a malformed rpc and keeps parsing", () => {
		const src = `syntax = "proto3";\npackage p;\nservice S { rpc Bad ; rpc Good(X) returns (Y); }`;
		const result = parseProto(src);
		expect(result.ok).toBe(false);
		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.methods.map(m => m.name)).toContain("Good");
	});
});

describe("parseProto — fixture: simple_service.proto", () => {
	it("parses without errors and captures syntax/package/import/service/messages", async () => {
		const result = parseProto(await load("simple_service.proto"));
		expect(result.ok).toBe(true);
		expect(result.file.syntax).toBe("proto3");
		expect(result.file.packageName).toBe("com.quest.config");
		expect(result.file.imports).toEqual([{ path: "google/protobuf/empty.proto", modifier: null }]);

		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.fqn).toBe("com.quest.config.ConfigService");
		expect(svc.methods).toHaveLength(2);
		expect(svc.methods[0]).toMatchObject({
			name: "GetConfig",
			requestType: "ConfigRequest",
			responseType: "ConfigResponse",
			clientStreaming: false,
			serverStreaming: false,
		});
		expect(svc.methods[1]).toMatchObject({
			name: "DeleteConfig",
			requestType: "ConfigRequest",
			responseType: ".google.protobuf.Empty",
		});

		const msgs = getMessages(result.file.declarations)
			.map(m => m.name)
			.sort();
		expect(msgs).toEqual(["ConfigRequest", "ConfigResponse"]);
	});
});

describe("parseProto — fixture: streaming.proto", () => {
	it("captures all four streaming flavors plus the trailing option block", async () => {
		const result = parseProto(await load("streaming.proto"));
		expect(result.ok).toBe(true);
		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.methods.map(m => [m.name, m.clientStreaming, m.serverStreaming])).toEqual([
			["Unary", false, false],
			["ServerStream", false, true],
			["ClientStream", true, false],
			["BidiStream", true, true],
		]);
	});
});

describe("parseProto — fixture: multi_service.proto", () => {
	it("captures two services and an enum forward-decl", async () => {
		const result = parseProto(await load("multi_service.proto"));
		expect(result.ok).toBe(true);
		const services = getServices(result.file.declarations);
		expect(services.map(s => s.fqn)).toEqual(["com.quest.multi.Alpha", "com.quest.multi.Beta"]);
		const enums = getEnums(result.file.declarations);
		expect(enums.map(e => e.fqn)).toEqual(["com.quest.multi.Status"]);
	});
});

describe("parseProto — fixture: no_package.proto", () => {
	it("yields service FQN equal to short name when packageName is empty", async () => {
		const result = parseProto(await load("no_package.proto"));
		expect(result.ok).toBe(true);
		expect(result.file.packageName).toBe("");
		const svc = getServices(result.file.declarations)[0]!;
		expect(svc.fqn).toBe("Standalone");
	});
});
