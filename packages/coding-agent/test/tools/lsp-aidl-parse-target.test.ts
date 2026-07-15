import { describe, expect, it } from "bun:test";
import { parseAidlTarget } from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/parse-target";

describe("parseAidlTarget", () => {
	it("parses a multi-segment-package FQN", () => {
		const r = parseAidlTarget("android.os.IServiceManager");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.pkg).toBe("android.os");
		expect(r.name).toBe("IServiceManager");
		expect(r.fqn).toBe("android.os.IServiceManager");
	});

	it("parses a bare short name", () => {
		const r = parseAidlTarget("IServiceManager");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.pkg).toBeNull();
		expect(r.name).toBe("IServiceManager");
		expect(r.fqn).toBe("IServiceManager");
	});

	it("trims surrounding whitespace", () => {
		const r = parseAidlTarget("  IServiceManager  ");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.name).toBe("IServiceManager");
	});

	it("errors on empty input", () => {
		expect("error" in parseAidlTarget("")).toBe(true);
	});

	it("errors on non-identifier characters", () => {
		const r = parseAidlTarget("Service-Manager");
		expect("error" in r).toBe(true);
	});

	it("errors on doubled dot or trailing dot", () => {
		expect("error" in parseAidlTarget("android..IServiceManager")).toBe(true);
		expect("error" in parseAidlTarget("android.os.")).toBe(true);
	});
});
