import { describe, expect, it } from "bun:test";
import {
	appendOverloadSuffix,
	javaToJniName,
	mangleIdentifier,
	mangleSignatureArgs,
	parseJniName,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/jni/name-mangling";

describe("mangleIdentifier", () => {
	it("passes alphanumerics through unchanged", () => {
		expect(mangleIdentifier("hashCode")).toBe("hashCode");
		expect(mangleIdentifier("foo123BAR")).toBe("foo123BAR");
	});

	it("escapes literal underscore as `_1`", () => {
		expect(mangleIdentifier("do_thing")).toBe("do_1thing");
		expect(mangleIdentifier("_leading")).toBe("_1leading");
	});

	it("escapes `;` as `_2` and `[` as `_3`", () => {
		expect(mangleIdentifier(";")).toBe("_2");
		expect(mangleIdentifier("[")).toBe("_3");
	});

	it("escapes `$` (inner-class separator) as `_00024`", () => {
		expect(mangleIdentifier("Outer$Inner")).toBe("Outer_00024Inner");
	});

	it("escapes other Unicode as `_0XXXX` (lowercase 4-hex)", () => {
		// Latin small letter e with acute = U+00E9
		expect(mangleIdentifier("é")).toBe("_000e9");
	});
});

describe("javaToJniName", () => {
	it("produces the canonical short-form for a simple FQN.method", () => {
		expect(javaToJniName("android.view.SurfaceControl", "nativeCreate")).toBe(
			"Java_android_view_SurfaceControl_nativeCreate",
		);
	});

	it("handles inner classes via `$` → `_00024`", () => {
		expect(javaToJniName("com.foo.Outer$Inner", "doIt")).toBe("Java_com_foo_Outer_00024Inner_doIt");
	});

	it("escapes underscores in identifier components", () => {
		expect(javaToJniName("com.foo.bar_baz.Class_Name", "do_thing")).toBe(
			"Java_com_foo_bar_1baz_Class_1Name_do_1thing",
		);
	});

	it("handles top-level / no-package class names", () => {
		expect(javaToJniName("Bare", "method")).toBe("Java_Bare_method");
	});

	it("matches the canonical AOSP sample for nativeCreateTransaction", () => {
		expect(javaToJniName("android.view.SurfaceControl", "nativeCreateTransaction")).toBe(
			"Java_android_view_SurfaceControl_nativeCreateTransaction",
		);
	});
});

describe("mangleSignatureArgs", () => {
	it("mangles primitive arg lists unchanged", () => {
		expect(mangleSignatureArgs("II")).toBe("II");
	});

	it("converts `/` to `_` as the JVM-path separator", () => {
		expect(mangleSignatureArgs("Ljava/lang/String")).toBe("Ljava_lang_String");
	});

	it("escapes `;` and `[` in array / object signatures", () => {
		expect(mangleSignatureArgs("Ljava/lang/String;")).toBe("Ljava_lang_String_2");
		expect(mangleSignatureArgs("[B")).toBe("_3B");
	});
});

describe("appendOverloadSuffix", () => {
	it("appends `__<args>` to the short form", () => {
		const short = javaToJniName("com.x.Y", "foo");
		const args = mangleSignatureArgs("II");
		expect(appendOverloadSuffix(short, args)).toBe("Java_com_x_Y_foo__II");
	});

	it("produces `__` for the no-arg case", () => {
		const short = javaToJniName("com.x.Y", "foo");
		expect(appendOverloadSuffix(short, "")).toBe("Java_com_x_Y_foo__");
	});
});

describe("parseJniName", () => {
	it("returns candidates ordered method-first (most likely)", () => {
		const candidates = parseJniName("Java_a_b_c");
		expect(candidates).toEqual([
			{ classFqn: "a.b", methodName: "c" },
			{ classFqn: "a", methodName: "b.c" },
		]);
	});

	it("round-trips a real mangled name", () => {
		const mangled = javaToJniName("android.view.SurfaceControl", "nativeCreate");
		const candidates = parseJniName(mangled);
		expect(candidates[0]).toEqual({
			classFqn: "android.view.SurfaceControl",
			methodName: "nativeCreate",
		});
	});

	it("decodes `_1` back to underscore", () => {
		const candidates = parseJniName("Java_a_b_do_1thing");
		expect(candidates[0]).toEqual({ classFqn: "a.b", methodName: "do_thing" });
	});

	it("decodes `_00024` back to `$` (inner class)", () => {
		const candidates = parseJniName("Java_com_foo_Outer_00024Inner_doIt");
		expect(candidates[0]).toEqual({
			classFqn: "com.foo.Outer$Inner",
			methodName: "doIt",
		});
	});

	it("strips a long-form `__<args>` suffix before parsing", () => {
		const candidates = parseJniName("Java_a_b_c__II");
		expect(candidates[0]).toEqual({ classFqn: "a.b", methodName: "c" });
	});

	it("returns an empty array when input lacks the `Java_` prefix", () => {
		expect(parseJniName("not_a_jni_name")).toEqual([]);
	});

	it("returns an empty array when the body has no separator (no method)", () => {
		expect(parseJniName("Java_lonely")).toEqual([]);
	});
});
