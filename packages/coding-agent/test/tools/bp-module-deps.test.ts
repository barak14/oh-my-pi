import { describe, expect, it } from "bun:test";
import {
	depsForKind,
	extractAllBpModuleBodies,
	extractBpModuleDeps,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/build-graph/bp-module-deps";

describe("extractBpModuleDeps — sub-task `a` generic libs map", () => {
	it("extracts srcs and a single static_libs prefix", () => {
		const body = `
			name: "libfoo",
			srcs: ["a.cpp"],
			static_libs: ["libstring"],
		`;
		const deps = extractBpModuleDeps(body);
		expect(deps.srcs).toEqual(["a.cpp"]);
		expect(deps.libs.get("static")).toEqual(["libstring"]);
	});

	it("captures every <prefix>_libs prefix into the map (regression for sub-task `a`)", () => {
		const body = `
			name: "liball",
			static_libs: ["libstring"],
			shared_libs: ["liblog", "libui"],
			whole_static_libs: ["libfoo"],
			header_libs: ["libqux_headers"],
			gradle_libs: ["PINpadSDK"],
			nxp_libs: ["libnxp_extras"],
		`;
		const deps = extractBpModuleDeps(body);
		expect(depsForKind(deps, "static")).toEqual(["libstring"]);
		expect(depsForKind(deps, "shared")).toEqual(["liblog", "libui"]);
		expect(depsForKind(deps, "whole_static")).toEqual(["libfoo"]);
		expect(depsForKind(deps, "header")).toEqual(["libqux_headers"]);
		expect(depsForKind(deps, "gradle")).toEqual(["PINpadSDK"]);
		expect(depsForKind(deps, "nxp")).toEqual(["libnxp_extras"]);
		// All six prefixes registered.
		expect([...deps.libs.keys()].sort()).toEqual(["gradle", "header", "nxp", "shared", "static", "whole_static"]);
	});

	it("depsForKind returns empty array for absent prefix", () => {
		const deps = extractBpModuleDeps(`name: "x"`);
		expect(depsForKind(deps, "static")).toEqual([]);
		expect(depsForKind(deps, "anything")).toEqual([]);
	});

	it("merges arch-conditional <prefix>_libs into one deduplicated list", () => {
		const body = `
			name: "libfoo",
			static_libs: ["libcommon"],
			arch: {
				arm: { static_libs: ["libarm", "libcommon"] },
				x86: { static_libs: ["libx86"] },
			},
		`;
		const deps = extractBpModuleDeps(body);
		expect(depsForKind(deps, "static").sort()).toEqual(["libarm", "libcommon", "libx86"]);
	});

	it("captures defaults", () => {
		const body = `name: "libwithdef", defaults: ["common_defaults"]`;
		const deps = extractBpModuleDeps(body);
		expect(deps.defaults).toEqual(["common_defaults"]);
	});

	it("returns empty arrays / map when fields are absent", () => {
		const deps = extractBpModuleDeps(`name: "libsparse"`);
		expect(deps.srcs).toEqual([]);
		expect(deps.libs.size).toBe(0);
		expect(deps.defaults).toEqual([]);
	});

	it("preserves filegroup `:name` references in srcs verbatim", () => {
		const body = `
			name: "libwithfg",
			srcs: [":generated_protos", "real.cpp"],
		`;
		const deps = extractBpModuleDeps(body);
		expect(deps.srcs.sort()).toEqual([":generated_protos", "real.cpp"]);
	});

	it("ignores <prefix>_libs hits inside line comments", () => {
		const body = `
			name: "libcom",
			// shared_libs: ["never"],
			static_libs: ["real"],
		`;
		const deps = extractBpModuleDeps(body);
		expect(depsForKind(deps, "shared")).toEqual([]);
		expect(depsForKind(deps, "static")).toEqual(["real"]);
	});

	it("the prefix word-boundary doesn't match `libs:` (no leading prefix)", () => {
		const body = `name: "libx", srcs: ["x.cpp"]`;
		// Even though `srcs: [` exists, the libs regex requires `<word>_libs:`,
		// so srcs is NOT captured into the libs map.
		const deps = extractBpModuleDeps(body);
		expect(deps.libs.size).toBe(0);
	});

	it("flattens srcs across nested arch overrides", () => {
		const body = `
			name: "libfoo",
			srcs: ["common.cpp"],
			arch: {
				arm: { srcs: ["arm.cpp"] },
				x86: { srcs: ["x86.cpp"] },
			},
		`;
		const deps = extractBpModuleDeps(body);
		expect(deps.srcs.sort()).toEqual(["arm.cpp", "common.cpp", "x86.cpp"]);
	});
});

describe("extractAllBpModuleBodies", () => {
	it("returns name/type/line/body slice for each top-level module", () => {
		const src = `
cc_library_static {
  name: "libone",
  srcs: ["a.cpp"],
}

gradle_android_library {
  name: "PINpadSDK",
  srcs: ["src/main/kotlin/X.kt"],
  gradle_libs: ["CommonUI"],
}
`;
		const bodies = extractAllBpModuleBodies(src);
		expect(bodies.map(b => b.name)).toEqual(["libone", "PINpadSDK"]);
		expect(bodies.map(b => b.type)).toEqual(["cc_library_static", "gradle_android_library"]);
		// Body slice is parseable by extractBpModuleDeps.
		const lib = bodies.find(b => b.name === "PINpadSDK");
		expect(lib).toBeDefined();
		const deps = extractBpModuleDeps(lib?.body ?? "");
		expect(depsForKind(deps, "gradle")).toEqual(["CommonUI"]);
	});

	it("handles an unterminated trailing brace gracefully (returns earlier modules)", () => {
		const src = `
			cc_library { name: "libgood", srcs: ["good.cpp"] }
			cc_library {
				name: "libbroken",
				srcs: [
		`;
		const bodies = extractAllBpModuleBodies(src);
		expect(bodies.map(b => b.name)).toContain("libgood");
	});
});
