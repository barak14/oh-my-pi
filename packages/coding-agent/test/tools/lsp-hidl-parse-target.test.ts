import { describe, expect, it } from "bun:test";
import { parseHidlTarget } from "@oh-my-pi/pi-coding-agent/lsp/protocol/hidl/parse-target";

describe("parseHidlTarget", () => {
	it("recognises a versioned FQN", () => {
		const r = parseHidlTarget("android.hardware.graphics.composer@2.2::IComposer");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.versioned).toBe(true);
		expect(r.fqn).toBe("android.hardware.graphics.composer@2.2::IComposer");
		expect(r.shortName).toBe("IComposer");
	});

	it("recognises a bare short name", () => {
		const r = parseHidlTarget("IComposer");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.versioned).toBe(false);
		expect(r.fqn).toBe("");
		expect(r.shortName).toBe("IComposer");
	});

	it("trims surrounding whitespace", () => {
		const r = parseHidlTarget("  IComposer  ");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.shortName).toBe("IComposer");
	});

	it("errors on partial syntax with `@` but no version segment", () => {
		const r = parseHidlTarget("pkg@1::IName");
		expect("error" in r).toBe(true);
	});

	it("errors on `@` without `::`", () => {
		const r = parseHidlTarget("pkg@1.0");
		expect("error" in r).toBe(true);
	});

	it("errors on names with dots when not versioned", () => {
		const r = parseHidlTarget("pkg.IName");
		expect("error" in r).toBe(true);
	});

	it("errors on empty input", () => {
		const r = parseHidlTarget("");
		expect("error" in r).toBe(true);
	});

	it("errors on input with version but bad short name", () => {
		const r = parseHidlTarget("pkg@1.0::");
		expect("error" in r).toBe(true);
	});
});
