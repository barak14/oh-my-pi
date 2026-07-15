import { describe, expect, it } from "bun:test";
import type { AidlInterface } from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/parser";
import { type StubName, shortStubNamesFor, stubNamesFor } from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/stub-names";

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

function byKind(names: StubName[], kind: StubName["kind"]): StubName | undefined {
	return names.find(n => n.kind === kind);
}

describe("stubNamesFor — canonical I-prefix interface", () => {
	const names = stubNamesFor(mkIface("android.database.IContentObserver"));

	it("emits exactly 6 stubs (java + cpp + cpp-ndk × 2 each)", () => {
		expect(names).toHaveLength(6);
		expect(names.filter(n => n.language === "java")).toHaveLength(2);
		expect(names.filter(n => n.language === "cpp")).toHaveLength(2);
		expect(names.filter(n => n.language === "cpp-ndk")).toHaveLength(2);
	});

	it("Java keeps the leading I and appends .Stub / .Stub.Proxy", () => {
		expect(byKind(names, "Stub")?.fqn).toBe("android.database.IContentObserver.Stub");
		expect(byKind(names, "Proxy")?.fqn).toBe("android.database.IContentObserver.Stub.Proxy");
	});

	it("C++ libbinder drops I, uses :: separator, keeps package namespace", () => {
		expect(byKind(names, "Bn")?.fqn).toBe("android::database::BnContentObserver");
		expect(byKind(names, "Bp")?.fqn).toBe("android::database::BpContentObserver");
	});

	it("NDK prepends aidl:: to the libbinder namespace", () => {
		expect(byKind(names, "BnNdk")?.fqn).toBe("aidl::android::database::BnContentObserver");
		expect(byKind(names, "BpNdk")?.fqn).toBe("aidl::android::database::BpContentObserver");
	});

	it("assigns server / client roles correctly", () => {
		const serverKinds = names
			.filter(n => n.role === "server")
			.map(n => n.kind)
			.sort();
		expect(serverKinds).toEqual((["Bn", "BnNdk", "Stub"] satisfies StubName["kind"][]).sort());
		const clientKinds = names
			.filter(n => n.role === "client")
			.map(n => n.kind)
			.sort();
		expect(clientKinds).toEqual((["Bp", "BpNdk", "Proxy"] satisfies StubName["kind"][]).sort());
	});
});

describe("stubNamesFor — non-canonical (no I-prefix)", () => {
	const names = stubNamesFor(mkIface("com.quest.MyService"));

	it("Java still suffixes .Stub / .Stub.Proxy", () => {
		expect(byKind(names, "Stub")?.fqn).toBe("com.quest.MyService.Stub");
		expect(byKind(names, "Proxy")?.fqn).toBe("com.quest.MyService.Stub.Proxy");
	});

	it("C++ prepends Bn / Bp in front of the full name (no I to strip)", () => {
		expect(byKind(names, "Bn")?.fqn).toBe("com::quest::BnMyService");
		expect(byKind(names, "BnNdk")?.fqn).toBe("aidl::com::quest::BnMyService");
	});
});

describe("stubNamesFor — interface with no package", () => {
	const names = stubNamesFor(mkIface("IStandalone"));

	it("Java omits package prefix", () => {
		expect(byKind(names, "Stub")?.fqn).toBe("IStandalone.Stub");
	});

	it("C++ has no namespace, just the Bn / Bp class name; NDK still gets aidl::", () => {
		expect(byKind(names, "Bn")?.fqn).toBe("BnStandalone");
		expect(byKind(names, "BnNdk")?.fqn).toBe("aidl::BnStandalone");
	});
});

describe("shortStubNamesFor", () => {
	it("emits the resolver fallback set for canonical I-prefix", () => {
		const short = shortStubNamesFor(mkIface("android.database.IContentObserver"));
		expect(short).toEqual([
			"IContentObserver.Stub",
			"IContentObserver.Stub.Proxy",
			"BnContentObserver",
			"BpContentObserver",
		]);
	});

	it("does not strip an absent I-prefix", () => {
		const short = shortStubNamesFor(mkIface("com.quest.MyService"));
		expect(short).toContain("BnMyService");
		expect(short).toContain("BpMyService");
	});
});
