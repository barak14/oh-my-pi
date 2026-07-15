import { describe, expect, it } from "bun:test";
import { stubNamesFor, stubStem } from "@oh-my-pi/pi-coding-agent/lsp/protocol/hidl/stub-names";

describe("stubStem", () => {
	it("drops the conventional leading I", () => {
		expect(stubStem("IComposer")).toBe("Composer");
	});

	it("returns the name unchanged when it doesn't start with I", () => {
		expect(stubStem("Foo")).toBe("Foo");
	});

	it("does not strip a single-char `I` (avoids zero-length stem)", () => {
		expect(stubStem("I")).toBe("I");
	});
});

describe("stubNamesFor", () => {
	it("emits the canonical stub family for IComposer", () => {
		expect(stubNamesFor("IComposer")).toEqual([
			"IComposer",
			"BnHwComposer",
			"BpHwComposer",
			"IHwComposer",
			"BsComposer",
		]);
	});

	it("emits stubs for non-I prefixed names without dropping any chars", () => {
		expect(stubNamesFor("Foo")).toEqual(["Foo", "BnHwFoo", "BpHwFoo", "IHwFoo", "BsFoo"]);
	});

	it("places the bare interface name first (most likely to surface concrete impls)", () => {
		expect(stubNamesFor("IMemtrack")[0]).toBe("IMemtrack");
	});
});
