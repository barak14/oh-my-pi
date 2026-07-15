import { describe, expect, it } from "bun:test";
import { parseAndroidMk } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/mk-parser";

describe("parseAndroidMk", () => {
	it("extracts a single shared-library module", () => {
		const src = [
			"LOCAL_PATH := $(call my-dir)",
			"include $(CLEAR_VARS)",
			"LOCAL_MODULE := libquest-ril",
			"LOCAL_SRC_FILES := ril.c",
			"include $(BUILD_SHARED_LIBRARY)",
		].join("\n");
		const r = parseAndroidMk(src);
		expect(r.modules).toHaveLength(1);
		expect(r.modules[0]).toMatchObject({ name: "libquest-ril", buildType: "SHARED_LIBRARY" });
	});

	it("separates two modules across CLEAR_VARS", () => {
		const src = [
			"include $(CLEAR_VARS)",
			"LOCAL_MODULE := first",
			"include $(BUILD_STATIC_LIBRARY)",
			"include $(CLEAR_VARS)",
			"LOCAL_MODULE := second",
			"include $(BUILD_EXECUTABLE)",
		].join("\n");
		const r = parseAndroidMk(src);
		expect(r.modules.map(m => m.name)).toEqual(["first", "second"]);
		expect(r.modules.map(m => m.buildType)).toEqual(["STATIC_LIBRARY", "EXECUTABLE"]);
	});

	it("ignores LOCAL_MODULE in commented lines", () => {
		const src = `# LOCAL_MODULE := commented_out\nLOCAL_MODULE := real\ninclude $(BUILD_PACKAGE)\n`;
		const r = parseAndroidMk(src);
		expect(r.modules).toHaveLength(1);
		expect(r.modules[0]?.name).toBe("real");
	});

	it("CLEAR_VARS resets a pending LOCAL_MODULE before the BUILD line", () => {
		const src = [
			"LOCAL_MODULE := stale",
			"include $(CLEAR_VARS)",
			"LOCAL_MODULE := fresh",
			"include $(BUILD_PACKAGE)",
		].join("\n");
		const r = parseAndroidMk(src);
		expect(r.modules).toHaveLength(1);
		expect(r.modules[0]?.name).toBe("fresh");
	});

	it("records 1-based line of the LOCAL_MODULE assignment", () => {
		const src = `\nLOCAL_MODULE := libpos\ninclude $(BUILD_SHARED_LIBRARY)\n`;
		const r = parseAndroidMk(src);
		expect(r.modules[0]?.line).toBe(2);
	});

	it("returns an empty module list when no BUILD_<TYPE> closes the assignment", () => {
		const r = parseAndroidMk(`LOCAL_MODULE := dangling\n`);
		expect(r.modules).toEqual([]);
	});

	it("path argument flows through to MkFile.path", () => {
		const src = `LOCAL_MODULE := x\ninclude $(BUILD_SHARED_LIBRARY)\n`;
		const r = parseAndroidMk(src, "vendor/quest/Android.mk");
		expect(r.path).toBe("vendor/quest/Android.mk");
	});
});
