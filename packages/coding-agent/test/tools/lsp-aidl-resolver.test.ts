import { describe, expect, it } from "bun:test";
import type { AidlFile, AidlInterface } from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/parser";
import {
	type AidlIndexView,
	classifyStubHits,
	lastSegment,
	lookupByName,
	matchStubHit,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/resolver";
import { stubNamesFor } from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/stub-names";
import type { SymbolInformation } from "@oh-my-pi/pi-coding-agent/lsp/types";

function mkIface(fqn: string): AidlInterface {
	const name = fqn.includes(".") ? fqn.slice(fqn.lastIndexOf(".") + 1) : fqn;
	return {
		kind: "interface",
		name,
		fqn,
		oneway: false,
		annotations: [],
		methods: [],
		line: 1,
		col: 1,
	};
}

function mkFile(iface: AidlInterface): AidlFile {
	const pkg = iface.fqn.includes(".") ? iface.fqn.slice(0, iface.fqn.lastIndexOf(".")) : "";
	return {
		path: "fixture.aidl",
		packageName: pkg,
		imports: [],
		declarations: [iface],
		diagnostics: [],
	};
}

function mkIndex(...ifaces: AidlInterface[]): AidlIndexView {
	const byFqn = new Map<string, AidlFile>();
	const byShortName = new Map<string, AidlFile[]>();
	for (const iface of ifaces) {
		const f = mkFile(iface);
		byFqn.set(iface.fqn, f);
		const bucket = byShortName.get(iface.name);
		if (bucket) bucket.push(f);
		else byShortName.set(iface.name, [f]);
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
	const iface = mkIface("android.database.IContentObserver");
	const index = mkIndex(iface);

	it("returns the decl for a strict FQN match", () => {
		const r = lookupByName(index, "android.database.IContentObserver");
		expect(r && "decl" in r && r.decl.fqn).toBe("android.database.IContentObserver");
	});

	it("returns the decl for a short-name match when unambiguous", () => {
		const r = lookupByName(index, "IContentObserver");
		expect(r && "decl" in r && r.decl.fqn).toBe("android.database.IContentObserver");
	});

	it("returns ambiguous wrapper when short name matches multiple packages", () => {
		const idx = mkIndex(mkIface("foo.bar.IService"), mkIface("baz.qux.IService"));
		const r = lookupByName(idx, "IService");
		if (!r || !("ambiguous" in r)) throw new Error("expected ambiguous result");
		expect(r.ambiguous.map(x => x.decl.fqn).sort()).toEqual(["baz.qux.IService", "foo.bar.IService"]);
	});

	it("returns null for unknown names", () => {
		expect(lookupByName(index, "IDoesNotExist")).toBeNull();
	});
});

describe("matchStubHit — Java (jdtls shape)", () => {
	const stubs = stubNamesFor(mkIface("android.database.IContentObserver"));
	const javaStub = stubs.find(s => s.kind === "Stub")!;
	const javaProxy = stubs.find(s => s.kind === "Proxy")!;

	it("matches Stub hit reported as name='Stub' / container=<iface FQN>", () => {
		expect(matchStubHit(mkHit("Stub", "android.database.IContentObserver"), javaStub)).toBe(true);
	});

	it("matches Stub.Proxy via container='IContentObserver.Stub'", () => {
		expect(matchStubHit(mkHit("Proxy", "android.database.IContentObserver.Stub"), javaProxy)).toBe(true);
	});

	it("rejects a stub hit when the package doesn't match", () => {
		expect(matchStubHit(mkHit("Stub", "org.elsewhere.IContentObserver"), javaStub)).toBe(false);
	});
});

describe("matchStubHit — C++ libbinder (clangd)", () => {
	const stubs = stubNamesFor(mkIface("android.database.IContentObserver"));
	const cppBn = stubs.find(s => s.kind === "Bn")!;
	const cppBp = stubs.find(s => s.kind === "Bp")!;

	it("matches a C++ Bn hit reported as fully-qualified name", () => {
		expect(matchStubHit(mkHit("android::database::BnContentObserver", ""), cppBn)).toBe(true);
	});

	it("matches a C++ Bn hit with split name + container namespace", () => {
		expect(matchStubHit(mkHit("BnContentObserver", "android::database"), cppBn)).toBe(true);
	});

	it("matches a C++ Bp hit similarly", () => {
		expect(matchStubHit(mkHit("BpContentObserver", "android::database"), cppBp)).toBe(true);
	});

	it("rejects libbinder match when classified against an NDK stub", () => {
		const ndkBn = stubs.find(s => s.kind === "BnNdk")!;
		expect(matchStubHit(mkHit("BnContentObserver", "android::database"), ndkBn)).toBe(false);
	});
});

describe("matchStubHit — C++ NDK (clangd)", () => {
	const stubs = stubNamesFor(mkIface("android.database.IContentObserver"));
	const ndkBn = stubs.find(s => s.kind === "BnNdk")!;

	it("matches NDK Bn hit with container namespace including aidl::", () => {
		expect(matchStubHit(mkHit("BnContentObserver", "aidl::android::database"), ndkBn)).toBe(true);
	});

	it("matches NDK Bn hit reported as fully-qualified name", () => {
		expect(matchStubHit(mkHit("aidl::android::database::BnContentObserver", ""), ndkBn)).toBe(true);
	});
});

describe("classifyStubHits", () => {
	const stubs = stubNamesFor(mkIface("android.database.IContentObserver"));

	it("buckets matching hits by stub kind", () => {
		const javaHit = mkHit("Stub", "android.database.IContentObserver");
		const cppHit = mkHit("android::database::BnContentObserver", "");
		const stray = mkHit("UnrelatedClass", "foo.bar");
		const { matched, unmatched } = classifyStubHits([javaHit, cppHit, stray], stubs);

		const javaStub = stubs.find(s => s.kind === "Stub")!;
		const cppBn = stubs.find(s => s.kind === "Bn")!;
		expect(matched.get(javaStub)).toEqual([javaHit]);
		expect(matched.get(cppBn)).toEqual([cppHit]);
		expect(unmatched).toEqual([stray]);
	});

	it("returns empty when no hits match", () => {
		const { matched, unmatched } = classifyStubHits([mkHit("Random", "xx.yy")], stubs);
		expect(matched.size).toBe(0);
		expect(unmatched).toHaveLength(1);
	});
});

describe("lastSegment", () => {
	it("splits on dots", () => {
		expect(lastSegment("android.database.IContentObserver.Stub")).toBe("Stub");
	});

	it("splits on double-colons", () => {
		expect(lastSegment("aidl::android::database::BnContentObserver")).toBe("BnContentObserver");
	});

	it("returns the input when there is no separator", () => {
		expect(lastSegment("IStandalone")).toBe("IStandalone");
	});
});
