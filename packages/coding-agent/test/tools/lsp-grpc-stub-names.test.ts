import { describe, expect, it } from "bun:test";
import type { ProtoService } from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/parser";
import { type StubName, shortStubNamesFor, stubNamesFor } from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/stub-names";

function mkService(fqn: string): ProtoService {
	const name = fqn.slice(fqn.lastIndexOf(".") + 1);
	return { kind: "service", name, fqn, methods: [], line: 1, col: 1 };
}

function byKind(names: StubName[], kind: StubName["kind"]): StubName | undefined {
	return names.find(n => n.kind === kind);
}

describe("stubNamesFor", () => {
	describe("com.quest.config.ConfigService (with package)", () => {
		const names = stubNamesFor(mkService("com.quest.config.ConfigService"));

		it("emits exactly 11 stubs", () => {
			expect(names).toHaveLength(11);
		});

		it("emits stubs across java / kotlin / cpp / ts", () => {
			const langs = new Set(names.map(n => n.language));
			expect(langs).toEqual(new Set(["java", "kotlin", "cpp", "ts"]));
		});

		it("emits 4 java / 2 kotlin / 2 cpp / 3 ts", () => {
			expect(names.filter(n => n.language === "java")).toHaveLength(4);
			expect(names.filter(n => n.language === "kotlin")).toHaveLength(2);
			expect(names.filter(n => n.language === "cpp")).toHaveLength(2);
			expect(names.filter(n => n.language === "ts")).toHaveLength(3);
		});

		it("Java: ImplBase + 3 client stubs nested under <Service>Grpc", () => {
			expect(byKind(names, "JavaImplBase")?.fqn).toBe("com.quest.config.ConfigServiceGrpc.ConfigServiceImplBase");
			expect(byKind(names, "JavaAsyncStub")?.fqn).toBe("com.quest.config.ConfigServiceGrpc.ConfigServiceStub");
			expect(byKind(names, "JavaBlockingStub")?.fqn).toBe(
				"com.quest.config.ConfigServiceGrpc.ConfigServiceBlockingStub",
			);
			expect(byKind(names, "JavaFutureStub")?.fqn).toBe(
				"com.quest.config.ConfigServiceGrpc.ConfigServiceFutureStub",
			);
		});

		it("Kotlin: Coroutine variants nested under <Service>GrpcKt", () => {
			expect(byKind(names, "KotlinCoroutineImplBase")?.fqn).toBe(
				"com.quest.config.ConfigServiceGrpcKt.ConfigServiceCoroutineImplBase",
			);
			expect(byKind(names, "KotlinCoroutineStub")?.fqn).toBe(
				"com.quest.config.ConfigServiceGrpcKt.ConfigServiceCoroutineStub",
			);
		});

		it("C++: package dots → :: and Service / Stub nested under service class", () => {
			expect(byKind(names, "CppService")?.fqn).toBe("com::quest::config::ConfigService::Service");
			expect(byKind(names, "CppStub")?.fqn).toBe("com::quest::config::ConfigService::Stub");
		});

		it("TS: emits the common server + client shapes (no package prefix)", () => {
			expect(byKind(names, "TsServerInterface")?.fqn).toBe("ConfigServiceServer");
			expect(byKind(names, "TsServiceImplementation")?.fqn).toBe("ConfigServiceServiceImplementation");
			expect(byKind(names, "TsClient")?.fqn).toBe("ConfigServiceClient");
		});

		it("server-role stubs are the impl-base / Service / Server / ServiceImplementation set", () => {
			const serverKinds = names
				.filter(n => n.role === "server")
				.map(n => n.kind)
				.sort();
			expect(serverKinds).toEqual(
				(
					[
						"CppService",
						"JavaImplBase",
						"KotlinCoroutineImplBase",
						"TsServerInterface",
						"TsServiceImplementation",
					] satisfies StubName["kind"][]
				).sort(),
			);
		});

		it("client-role stubs are everything else", () => {
			const clientKinds = names
				.filter(n => n.role === "client")
				.map(n => n.kind)
				.sort();
			expect(clientKinds).toEqual(
				(
					[
						"CppStub",
						"JavaAsyncStub",
						"JavaBlockingStub",
						"JavaFutureStub",
						"KotlinCoroutineStub",
						"TsClient",
					] satisfies StubName["kind"][]
				).sort(),
			);
		});
	});

	describe("service with no package", () => {
		const names = stubNamesFor(mkService("Standalone"));

		it("Java omits package prefix on nested stubs", () => {
			expect(byKind(names, "JavaImplBase")?.fqn).toBe("StandaloneGrpc.StandaloneImplBase");
			expect(byKind(names, "JavaAsyncStub")?.fqn).toBe("StandaloneGrpc.StandaloneStub");
		});

		it("Kotlin omits package prefix on GrpcKt stubs", () => {
			expect(byKind(names, "KotlinCoroutineImplBase")?.fqn).toBe("StandaloneGrpcKt.StandaloneCoroutineImplBase");
		});

		it("C++ has no namespace, just the nested class names", () => {
			expect(byKind(names, "CppService")?.fqn).toBe("Standalone::Service");
			expect(byKind(names, "CppStub")?.fqn).toBe("Standalone::Stub");
		});

		it("TS shapes are unchanged (never had a package prefix)", () => {
			expect(byKind(names, "TsClient")?.fqn).toBe("StandaloneClient");
		});
	});
});

describe("shortStubNamesFor", () => {
	it("emits the resolver fallback set for a packaged service", () => {
		const short = shortStubNamesFor(mkService("com.quest.config.ConfigService"));
		expect(short).toContain("ConfigServiceImplBase");
		expect(short).toContain("ConfigServiceStub");
		expect(short).toContain("ConfigServiceBlockingStub");
		expect(short).toContain("ConfigServiceFutureStub");
		expect(short).toContain("ConfigServiceCoroutineImplBase");
		expect(short).toContain("ConfigServiceCoroutineStub");
		expect(short).toContain("ConfigService::Service");
		expect(short).toContain("ConfigService::Stub");
		expect(short).toContain("ConfigServiceServer");
		expect(short).toContain("ConfigServiceServiceImplementation");
		expect(short).toContain("ConfigServiceClient");
	});

	it("returns the same fallback set whether or not the service is packaged", () => {
		const a = shortStubNamesFor(mkService("Standalone"));
		const b = shortStubNamesFor(mkService("pkg.Standalone"));
		expect(a).toEqual(b);
	});
});
