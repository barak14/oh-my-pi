import { describe, expect, it } from "bun:test";
import { parseHidl } from "@oh-my-pi/pi-coding-agent/lsp/protocol/hidl/parser";

describe("parseHidl", () => {
	it("parses a versioned package + a single interface (real IMemtrack shape)", () => {
		const text = `
      package android.hardware.memtrack@1.0;

      interface IMemtrack {
        getMemory(int32_t pid, MemtrackType type)
                generates (MemtrackStatus retval, vec<MemtrackRecord> records);
      };
    `;
		const f = parseHidl(text);
		expect(f.package).toEqual({
			name: "android.hardware.memtrack",
			major: 1,
			minor: 0,
			fqn: "android.hardware.memtrack@1.0",
		});
		expect(f.interfaces).toHaveLength(1);
		const iface = f.interfaces[0]!;
		expect(iface.name).toBe("IMemtrack");
		expect(iface.fqn).toBe("android.hardware.memtrack@1.0::IMemtrack");
		expect(iface.methods).toHaveLength(1);
		expect(iface.methods[0]!.name).toBe("getMemory");
		expect(iface.methods[0]!.argsRaw).toBe("int32_t pid, MemtrackType type");
		expect(iface.methods[0]!.generatesRaw).toBe("MemtrackStatus retval, vec<MemtrackRecord> records");
	});

	it("captures `extends @<v>::<Iface>` for same-package inheritance (IComposer 2.2 → 2.1)", () => {
		const text = `
      package android.hardware.graphics.composer@2.2;
      import @2.1::IComposer;
      interface IComposer extends @2.1::IComposer {
      };
    `;
		const f = parseHidl(text);
		expect(f.interfaces[0]!.extends).toEqual({
			raw: "@2.1::IComposer",
			shortName: "IComposer",
			version: "2.1",
		});
		expect(f.imports.map(i => i.raw)).toEqual(["@2.1::IComposer"]);
	});

	it("captures `extends <fqn>@<v>::<Iface>` for cross-package inheritance", () => {
		const text = `
      package android.hardware.foo@2.0;
      interface IBar extends android.hardware.other@1.5::IThing {
      };
    `;
		const f = parseHidl(text);
		expect(f.interfaces[0]!.extends).toEqual({
			raw: "android.hardware.other@1.5::IThing",
			shortName: "IThing",
			version: "1.5",
		});
	});

	it("handles multiple methods + multi-line signatures", () => {
		const text = `
      package x.y@1.0;
      interface IFoo {
        first(int32_t a) generates (bool ok);
        second();
        third(string name)
                generates (vec<int32_t> nums, bool ok);
      };
    `;
		const f = parseHidl(text);
		expect(f.interfaces[0]!.methods.map(m => m.name)).toEqual(["first", "second", "third"]);
		expect(f.interfaces[0]!.methods[1]!.argsRaw).toBe("");
		expect(f.interfaces[0]!.methods[1]!.generatesRaw).toBeNull();
	});

	it("strips `//` and `/* … */` comments before parsing", () => {
		const text = `
      // header
      package x.y@1.0;
      /* keep going */
      interface IFoo {
        // method-level comment
        a();   /* trailing */
        // b() — commented out, must NOT be parsed
        c();
      };
    `;
		const f = parseHidl(text);
		expect(f.interfaces[0]!.methods.map(m => m.name)).toEqual(["a", "c"]);
	});

	it("does not return null methods when the body is empty", () => {
		const text = `
      package x.y@1.0;
      interface IEmpty {
      };
    `;
		const f = parseHidl(text);
		expect(f.interfaces[0]!.methods).toEqual([]);
	});

	it("reports a diagnostic for an unterminated interface", () => {
		const text = `
      package x.y@1.0;
      interface IFoo {
        a();
    `;
		const f = parseHidl(text);
		expect(f.interfaces).toEqual([]);
		expect(f.diagnostics.some(d => /missing a closing brace/.test(d.message))).toBe(true);
	});

	it("records 1-based line / col of each interface opener", () => {
		const text = ["package x@1.0;", "", "interface IOne {", "};", "interface ITwo {", "};"].join("\n");
		const f = parseHidl(text);
		expect(f.interfaces[0]!.line).toBe(3);
		expect(f.interfaces[1]!.line).toBe(5);
	});

	it("parses bare (`extends IFoo`, no version) inherits as best-effort", () => {
		const text = `
      package x@1.0;
      interface IBar extends IFoo {};
    `;
		const f = parseHidl(text);
		expect(f.interfaces[0]!.extends).toEqual({
			raw: "IFoo",
			shortName: "IFoo",
		});
	});

	it("ignores HIDL keywords (`vec`, `oneway`) when scanning for method openers", () => {
		const text = `
      package x@1.0;
      interface IFoo {
        oneway notify();
        ping(vec<int32_t> nums);
      };
    `;
		const f = parseHidl(text);
		expect(f.interfaces[0]!.methods.map(m => m.name)).toEqual(["notify", "ping"]);
	});

	it("returns an empty `interfaces` list when the file has no interface", () => {
		const text = `
      package x@1.0;
      // typedef-only file
    `;
		const f = parseHidl(text);
		expect(f.interfaces).toEqual([]);
	});
});
