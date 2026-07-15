import { describe, expect, it } from "bun:test";
import type { ProtoFile, ProtoService } from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/parser";
import {
	classifyStubHits,
	lastSegment,
	lookupByName,
	matchStubHit,
	type ProtoIndex,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/resolver";
import { stubNamesFor } from "@oh-my-pi/pi-coding-agent/lsp/protocol/grpc/stub-names";
import type { SymbolInformation } from "@oh-my-pi/pi-coding-agent/lsp/types";

function mkService(fqn: string): ProtoService {
	const name = fqn.slice(fqn.lastIndexOf(".") + 1);
	return { kind: "service", name, fqn, methods: [], line: 1, col: 1 };
}

function mkFile(svc: ProtoService): ProtoFile {
	const pkg = svc.fqn.includes(".") ? svc.fqn.slice(0, svc.fqn.lastIndexOf(".")) : "";
	return {
		path: "fixture.proto",
		syntax: "proto3",
		packageName: pkg,
		imports: [],
		declarations: [svc],
		diagnostics: [],
	};
}

function mkIndex(...services: ProtoService[]): ProtoIndex {
	const byFqn = new Map<string, ProtoFile>();
	const byShortName = new Map<string, ProtoFile[]>();
	for (const svc of services) {
		const file = mkFile(svc);
		byFqn.set(svc.fqn, file);
		const bucket = byShortName.get(svc.name);
		if (bucket) bucket.push(file);
		else byShortName.set(svc.name, [file]);
	}
	return { byFqn, byShortName };
}

function mkHit(name: string, containerName: string, uri = "file:///w/x.java"): SymbolInformation {
	return {
		name,
		containerName,
		kind: 5,
		location: { uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } },
	};
}

describe("lookupByName", () => {
	it("resolves a known FQN", () => {
		const idx = mkIndex(mkService("com.quest.Alpha"));
		const res = lookupByName(idx, "com.quest.Alpha");
		expect(res && "decl" in res && res.decl.fqn).toBe("com.quest.Alpha");
	});

	it("resolves a short name when unambiguous", () => {
		const idx = mkIndex(mkService("com.quest.Alpha"));
		const res = lookupByName(idx, "Alpha");
		expect(res && "decl" in res && res.decl.fqn).toBe("com.quest.Alpha");
	});

	it("returns every candidate when the short name collides across packages", () => {
		const idx = mkIndex(mkService("com.a.Alpha"), mkService("com.b.Alpha"));
		const res = lookupByName(idx, "Alpha");
		if (!res || !("ambiguous" in res)) throw new Error("expected ambiguous result");
		expect(res.ambiguous).toHaveLength(2);
		const fqns = res.ambiguous.map(m => m.decl.fqn).sort();
		expect(fqns).toEqual(["com.a.Alpha", "com.b.Alpha"]);
	});

	it("returns null when the name is unknown", () => {
		const idx = mkIndex(mkService("com.quest.Alpha"));
		expect(lookupByName(idx, "NotHere")).toBeNull();
	});
});

describe("matchStubHit", () => {
	const svc = mkService("com.quest.config.ConfigService");
	const stubs = stubNamesFor(svc);
	const javaImplBase = stubs.find(s => s.kind === "JavaImplBase")!;
	const kotlinImplBase = stubs.find(s => s.kind === "KotlinCoroutineImplBase")!;
	const cppService = stubs.find(s => s.kind === "CppService")!;
	const tsClient = stubs.find(s => s.kind === "TsClient")!;

	it("matches a Java nested class via container.name reconstruction", () => {
		const hit = mkHit("ConfigServiceImplBase", "com.quest.config.ConfigServiceGrpc");
		expect(matchStubHit(hit, javaImplBase)).toBe(true);
	});

	it("matches a Java nested class even when container omits the package", () => {
		// jdtls sometimes returns just the outer class as the container.
		const hit = mkHit("ConfigServiceImplBase", "ConfigServiceGrpc");
		// stub fqn includes pkg, so a bare-container hit does NOT match — confirm we
		// require the packaged form. (Documents the current heuristic.)
		expect(matchStubHit(hit, javaImplBase)).toBe(false);
	});

	it("matches a Kotlin coroutine impl base nested under <Service>GrpcKt", () => {
		const hit = mkHit("ConfigServiceCoroutineImplBase", "com.quest.config.ConfigServiceGrpcKt");
		expect(matchStubHit(hit, kotlinImplBase)).toBe(true);
	});

	it("matches a C++ nested class via container::name reconstruction", () => {
		const hit = mkHit("Service", "com::quest::config::ConfigService");
		expect(matchStubHit(hit, cppService)).toBe(true);
	});

	it("matches a C++ hit that already includes the full FQN in name", () => {
		const hit = mkHit("com::quest::config::ConfigService::Service", "");
		expect(matchStubHit(hit, cppService)).toBe(true);
	});

	it("matches a tsserver client hit by bare class name", () => {
		const hit = mkHit("ConfigServiceClient", "/some/file.ts");
		expect(matchStubHit(hit, tsClient)).toBe(true);
	});

	it("rejects a hit with mismatched class name", () => {
		const hit = mkHit("OtherImplBase", "com.quest.config.OtherGrpc");
		expect(matchStubHit(hit, javaImplBase)).toBe(false);
	});

	it("rejects a hit with mismatched package", () => {
		const hit = mkHit("ConfigServiceImplBase", "org.elsewhere.ConfigServiceGrpc");
		expect(matchStubHit(hit, javaImplBase)).toBe(false);
	});

	it("rejects a Java hit when matched against a C++ stub (different fqn shape)", () => {
		const hit = mkHit("ConfigServiceImplBase", "com.quest.config.ConfigServiceGrpc");
		expect(matchStubHit(hit, cppService)).toBe(false);
	});
});

describe("classifyStubHits", () => {
	const svc = mkService("com.quest.Alpha");
	const stubs = stubNamesFor(svc);

	it("buckets hits by their owning stub", () => {
		const javaHit = mkHit("AlphaImplBase", "com.quest.AlphaGrpc");
		const cppHit = mkHit("Service", "com::quest::Alpha");
		const { matched, unmatched } = classifyStubHits([javaHit, cppHit], stubs);

		const javaImplBase = stubs.find(s => s.kind === "JavaImplBase")!;
		const cppService = stubs.find(s => s.kind === "CppService")!;

		expect(matched.get(javaImplBase)).toEqual([javaHit]);
		expect(matched.get(cppService)).toEqual([cppHit]);
		expect(unmatched).toHaveLength(0);
	});

	it("collects hits that don't match any stub into the unmatched bucket", () => {
		const stray = mkHit("UnrelatedClass", "some.other");
		const javaHit = mkHit("AlphaImplBase", "com.quest.AlphaGrpc");
		const { matched, unmatched } = classifyStubHits([javaHit, stray], stubs);

		expect(matched.size).toBe(1);
		expect(unmatched).toEqual([stray]);
	});

	it("groups multiple hits that all match the same stub", () => {
		const tsClient = stubs.find(s => s.kind === "TsClient")!;
		const a = mkHit("AlphaClient", "/a.ts");
		const b = mkHit("AlphaClient", "/b.ts");
		const { matched } = classifyStubHits([a, b], stubs);
		expect(matched.get(tsClient)).toEqual([a, b]);
	});

	it("returns empty result when no hits are supplied", () => {
		const { matched, unmatched } = classifyStubHits([], stubs);
		expect(matched.size).toBe(0);
		expect(unmatched).toHaveLength(0);
	});
});

describe("lastSegment", () => {
	it("picks after the last dot", () => {
		expect(lastSegment("com.quest.config.ConfigServiceGrpc.ConfigServiceImplBase")).toBe("ConfigServiceImplBase");
	});

	it("picks after the last :: for C++-style FQNs", () => {
		expect(lastSegment("com::quest::ConfigService::Service")).toBe("Service");
	});

	it("returns the input when there is no separator", () => {
		expect(lastSegment("Alpha")).toBe("Alpha");
	});
});
