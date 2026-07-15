import { describe, expect, it } from "bun:test";
import { parseAndroidBp } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/parser";

describe("parseAndroidBp", () => {
	it("parses a single cc_library_static with a name", () => {
		const r = parseAndroidBp(`cc_library_static { name: "libfoo", srcs: ["a.cpp"] }`);
		expect(r.ok).toBe(true);
		expect(r.file.modules).toHaveLength(1);
		expect(r.file.modules[0]?.name).toBe("libfoo");
		expect(r.file.modules[0]?.type).toBe("cc_library_static");
	});

	it("parses two modules in one file", () => {
		const src = `
			cc_library_static { name: "libone", srcs: ["a.cpp"] }
			cc_binary { name: "bintwo", srcs: ["b.cpp"] }
		`;
		const r = parseAndroidBp(src);
		expect(r.ok).toBe(true);
		expect(r.file.modules.map(m => m.name).sort()).toEqual(["bintwo", "libone"]);
		expect(r.file.modules.map(m => m.type).sort()).toEqual(["cc_binary", "cc_library_static"]);
	});

	it("preserves custom Soong plugin types (gradle_android_app passthrough)", () => {
		const src = `gradle_android_app { name: "QuestAbout", manifest: "QuestAbout/src/main/AndroidManifest.xml" }`;
		const r = parseAndroidBp(src);
		expect(r.ok).toBe(true);
		expect(r.file.modules[0]?.type).toBe("gradle_android_app");
		expect(r.file.modules[0]?.name).toBe("QuestAbout");
	});

	it("preserves custom Soong plugin types (gradle_android_library passthrough)", () => {
		const src = `gradle_android_library { name: "PINpadSDK" }`;
		const r = parseAndroidBp(src);
		expect(r.ok).toBe(true);
		expect(r.file.modules[0]?.type).toBe("gradle_android_library");
		expect(r.file.modules[0]?.name).toBe("PINpadSDK");
	});

	it("handles nested objects in target.<arch>", () => {
		const src = `
			cc_library_static {
				name: "libnested",
				target: {
					darwin: { enabled: false },
					linux: { enabled: true },
				},
			}
		`;
		const r = parseAndroidBp(src);
		expect(r.ok).toBe(true);
		expect(r.file.modules[0]?.name).toBe("libnested");
	});

	it("handles list values containing braces", () => {
		const src = `cc_library_static { name: "libtricky", cflags: ["-DFOO={1}", "-DBAR={\\"a\\":1}"] }`;
		const r = parseAndroidBp(src);
		expect(r.ok).toBe(true);
		expect(r.file.modules[0]?.name).toBe("libtricky");
	});

	it("skips a top-level variable assignment without confusing the next module", () => {
		const src = `
			myList = ["a", "b"]
			cc_library_static { name: "libafter" }
		`;
		const r = parseAndroidBp(src);
		const names = r.file.modules.map(m => m.name);
		expect(names).toContain("libafter");
	});

	it("captures soong_namespace as a top-level decl", () => {
		const src = `
			soong_namespace { imports: ["foo/bar"] }
			cc_library_static { name: "libreal" }
		`;
		const r = parseAndroidBp(src);
		const types = r.file.modules.map(m => m.type).sort();
		expect(types).toEqual(["cc_library_static", "soong_namespace"]);
	});

	it("records 1-based line/col of the module-type token", () => {
		const src = `\n\ncc_library_static {\n  name: "libpos",\n}\n`;
		const r = parseAndroidBp(src);
		expect(r.file.modules[0]?.line).toBe(3);
		expect(r.file.modules[0]?.col).toBe(1);
	});

	it("strips line and block comments inside a body", () => {
		const src = `
			cc_library_static {
				// a line comment
				name: "libcommented", /* block */
				srcs: ["a.cpp"],
			}
		`;
		const r = parseAndroidBp(src);
		expect(r.file.modules[0]?.name).toBe("libcommented");
	});

	it("returns an empty module list for a file with only comments", () => {
		const r = parseAndroidBp(`// hi\n/* there */\n`);
		expect(r.ok).toBe(true);
		expect(r.file.modules).toEqual([]);
	});

	it("ignores nested `name:` from a sub-block", () => {
		const src = `
			cc_library_static {
				name: "libouter",
				target: { android: { name: "should_be_ignored" } },
			}
		`;
		const r = parseAndroidBp(src);
		// Outer name wins; the inner `name:` lives at depth>1 and is skipped.
		expect(r.file.modules[0]?.name).toBe("libouter");
	});

	it("records an empty name when the module omits a `name:` field", () => {
		const r = parseAndroidBp(`cc_defaults { /* no name */ }`);
		expect(r.file.modules[0]?.type).toBe("cc_defaults");
		expect(r.file.modules[0]?.name).toBe("");
	});

	it("emits a warning diagnostic on unexpected top-level token", () => {
		const r = parseAndroidBp(`{ stray }`);
		expect(r.file.diagnostics.some(d => d.severity === "warning")).toBe(true);
	});

	it("path argument flows through to BpFile.path", () => {
		const r = parseAndroidBp(`cc_library { name: "libp" }`, "vendor/quest/Android.bp");
		expect(r.file.path).toBe("vendor/quest/Android.bp");
	});

	it("parses a gradle_android_app with srcs and gradle_libs preserved at the parser level", () => {
		const src = `
			gradle_android_app {
				name: "QuestAbout",
				manifest: "QuestAbout/src/main/AndroidManifest.xml",
				gradle_libs: ["PINpadSDK"],
				srcs: ["QuestAbout/src/**/*.kt"],
			}
		`;
		const r = parseAndroidBp(src);
		expect(r.ok).toBe(true);
		expect(r.file.modules[0]?.name).toBe("QuestAbout");
		expect(r.file.modules[0]?.type).toBe("gradle_android_app");
	});
});
