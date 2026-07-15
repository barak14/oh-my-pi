import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ModuleEntry, ModuleIndex } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/types";
import { moduleNodeKind } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/types";
import {
	buildBuildGraph,
	findReverseDeps,
	findSourceOwners,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/build-graph/build-graph";

let root: string;

async function write(rel: string, content: string): Promise<void> {
	const abs = path.join(root, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, content);
}

function fakeIndex(entries: ModuleEntry[]): ModuleIndex {
	const byName = new Map<string, ModuleEntry>();
	for (const e of entries) byName.set(e.name, e);
	return {
		byName,
		duplicates: new Map(),
		entries,
		diagnostics: [],
		stats: { bpFiles: 0, mkFiles: 0, modules: entries.length, durationMs: 0, rootsSkipped: 0 },
	};
}

function bpModule(name: string, file: string, type = "cc_library", line = 1): ModuleEntry {
	return { name, type, file, line, col: 1, source: "bp", nodeKind: moduleNodeKind("bp", type) };
}

function mkModule(name: string, file: string, line = 1): ModuleEntry {
	return {
		name,
		type: "SHARED_LIBRARY",
		file,
		line,
		col: 1,
		source: "mk",
		nodeKind: "make",
	};
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-build-graph-"));
});

afterEach(async () => {
	if (root) await fs.rm(root, { recursive: true, force: true });
});

describe("buildBuildGraph", () => {
	it("indexes srcs and reverse deps from a single bp file", async () => {
		await write(
			"frameworks/native/services/surfaceflinger/Android.bp",
			`cc_binary {
				name: "surfaceflinger",
				srcs: ["main_surfaceflinger.cpp"],
				static_libs: ["libstring"],
				shared_libs: ["liblog"],
			}`,
		);
		const index = fakeIndex([
			bpModule("surfaceflinger", "frameworks/native/services/surfaceflinger/Android.bp", "cc_binary"),
		]);
		const graph = await buildBuildGraph(root, index);
		expect(graph.byName.get("surfaceflinger")?.deps?.libs.get("static")).toEqual(["libstring"]);
		expect(graph.bySource.get("frameworks/native/services/surfaceflinger/main_surfaceflinger.cpp")?.[0]?.name).toBe(
			"surfaceflinger",
		);
		expect(graph.reverseDeps.get("libstring")?.[0]?.name).toBe("surfaceflinger");
		expect(graph.reverseDeps.get("liblog")?.[0]?.name).toBe("surfaceflinger");
		expect(graph.stats.mkModulesSkipped).toBe(0);
		expect(graph.stats.bpModulesIndexed).toBe(1);
	});

	it("counts .mk modules as skipped sinks", async () => {
		await write("frameworks/Android.mk", "# noop\n");
		const index = fakeIndex([mkModule("libfromMk", "frameworks/Android.mk")]);
		const graph = await buildBuildGraph(root, index);
		expect(graph.stats.mkModulesSkipped).toBe(1);
		expect(graph.stats.bpModulesIndexed).toBe(0);
		expect(graph.byName.get("libfromMk")?.deps).toBeNull();
	});

	it("preserves filegroup `:name` references under their colon-prefixed key", async () => {
		await write(
			"frameworks/Android.bp",
			`cc_library {
				name: "libwithfg",
				srcs: [":generated_protos", "real.cpp"],
			}`,
		);
		const index = fakeIndex([bpModule("libwithfg", "frameworks/Android.bp")]);
		const graph = await buildBuildGraph(root, index);
		expect(graph.bySource.get(":generated_protos")?.[0]?.name).toBe("libwithfg");
		expect(graph.bySource.get("frameworks/real.cpp")?.[0]?.name).toBe("libwithfg");
	});

	it("groups multiple modules in one bp file into a single read", async () => {
		await write(
			"frameworks/Android.bp",
			`cc_library_static { name: "libone", srcs: ["a.cpp"] }
			 cc_library_static { name: "libtwo", srcs: ["b.cpp"] }`,
		);
		const index = fakeIndex([
			bpModule("libone", "frameworks/Android.bp"),
			bpModule("libtwo", "frameworks/Android.bp", "cc_library", 2),
		]);
		const graph = await buildBuildGraph(root, index);
		expect(graph.byName.size).toBe(2);
		expect(graph.bySource.get("frameworks/a.cpp")?.[0]?.name).toBe("libone");
		expect(graph.bySource.get("frameworks/b.cpp")?.[0]?.name).toBe("libtwo");
	});
});

describe("findSourceOwners", () => {
	it("returns the modules that include the resolved source path", async () => {
		await write("a/Android.bp", `cc_library { name: "liba", srcs: ["x.cpp"] }`);
		const index = fakeIndex([bpModule("liba", "a/Android.bp")]);
		const graph = await buildBuildGraph(root, index);
		expect(findSourceOwners(graph, "a/x.cpp").map(m => m.name)).toEqual(["liba"]);
	});

	it("falls back to basename match when the exact path key is missing", async () => {
		await write("a/Android.bp", `cc_library { name: "liba", srcs: ["x.cpp"] }`);
		const index = fakeIndex([bpModule("liba", "a/Android.bp")]);
		const graph = await buildBuildGraph(root, index);
		expect(findSourceOwners(graph, "x.cpp").map(m => m.name)).toEqual(["liba"]);
	});

	it("returns empty when the source is unknown", async () => {
		const graph = await buildBuildGraph(root, fakeIndex([]));
		expect(findSourceOwners(graph, "nope.cpp")).toEqual([]);
	});
});

describe("findReverseDeps — generic edge traversal", () => {
	it("returns direct reverse deps", async () => {
		await write(
			"a/Android.bp",
			`cc_library { name: "liba", srcs: ["a.cpp"] }
			 cc_binary  { name: "binx", srcs: ["x.cpp"], static_libs: ["liba"] }`,
		);
		const index = fakeIndex([bpModule("liba", "a/Android.bp"), bpModule("binx", "a/Android.bp", "cc_binary", 2)]);
		const graph = await buildBuildGraph(root, index);
		expect(findReverseDeps(graph, "liba").map(m => m.name)).toEqual(["binx"]);
	});

	it("walks the dep graph transitively", async () => {
		await write(
			"a/Android.bp",
			`cc_library_static { name: "liba", srcs: ["a.cpp"] }
			 cc_library_static { name: "libb", srcs: ["b.cpp"], static_libs: ["liba"] }
			 cc_binary         { name: "binc", srcs: ["c.cpp"], static_libs: ["libb"] }`,
		);
		const index = fakeIndex([
			bpModule("liba", "a/Android.bp"),
			bpModule("libb", "a/Android.bp", "cc_library_static", 2),
			bpModule("binc", "a/Android.bp", "cc_binary", 3),
		]);
		const graph = await buildBuildGraph(root, index);
		expect(
			findReverseDeps(graph, "liba")
				.map(m => m.name)
				.sort(),
		).toEqual(["binc", "libb"]);
	});

	it("does not recurse forever on a dep cycle", async () => {
		await write(
			"a/Android.bp",
			`cc_library { name: "libcyc1", static_libs: ["libcyc2"] }
			 cc_library { name: "libcyc2", static_libs: ["libcyc1"] }`,
		);
		const index = fakeIndex([
			bpModule("libcyc1", "a/Android.bp"),
			bpModule("libcyc2", "a/Android.bp", "cc_library", 2),
		]);
		const graph = await buildBuildGraph(root, index);
		expect(findReverseDeps(graph, "libcyc1").map(m => m.name)).toEqual(["libcyc2"]);
	});

	it("respects maxDepth", async () => {
		await write(
			"a/Android.bp",
			`cc_library_static { name: "liba" }
			 cc_library_static { name: "libb", static_libs: ["liba"] }
			 cc_library_static { name: "libc", static_libs: ["libb"] }`,
		);
		const index = fakeIndex([
			bpModule("liba", "a/Android.bp"),
			bpModule("libb", "a/Android.bp", "cc_library_static", 2),
			bpModule("libc", "a/Android.bp", "cc_library_static", 3),
		]);
		const graph = await buildBuildGraph(root, index);
		expect(findReverseDeps(graph, "liba", { maxDepth: 1 }).map(m => m.name)).toEqual(["libb"]);
		expect(
			findReverseDeps(graph, "liba", { maxDepth: 8 })
				.map(m => m.name)
				.sort(),
		).toEqual(["libb", "libc"]);
	});

	it("aggregates link-time deps across static / shared / whole_static / header_libs (regression for sub-task `a`)", async () => {
		await write(
			"a/Android.bp",
			`cc_library { name: "libtarget" }
			 cc_binary  { name: "binA", static_libs: ["libtarget"] }
			 cc_binary  { name: "binB", shared_libs: ["libtarget"] }
			 cc_binary  { name: "binC", whole_static_libs: ["libtarget"] }
			 cc_binary  { name: "binD", header_libs: ["libtarget"] }`,
		);
		const index = fakeIndex([
			bpModule("libtarget", "a/Android.bp"),
			bpModule("binA", "a/Android.bp", "cc_binary", 2),
			bpModule("binB", "a/Android.bp", "cc_binary", 3),
			bpModule("binC", "a/Android.bp", "cc_binary", 4),
			bpModule("binD", "a/Android.bp", "cc_binary", 5),
		]);
		const graph = await buildBuildGraph(root, index);
		expect(
			findReverseDeps(graph, "libtarget")
				.map(m => m.name)
				.sort(),
		).toEqual(["binA", "binB", "binC", "binD"]);
	});

	it("ignores `defaults:` (mixin, not link)", async () => {
		await write(
			"a/Android.bp",
			`cc_defaults { name: "common_defaults" }
			 cc_library  { name: "libuses", defaults: ["common_defaults"] }`,
		);
		const index = fakeIndex([
			bpModule("common_defaults", "a/Android.bp", "cc_defaults"),
			bpModule("libuses", "a/Android.bp", "cc_library", 2),
		]);
		const graph = await buildBuildGraph(root, index);
		expect(findReverseDeps(graph, "common_defaults")).toEqual([]);
	});
});

describe("sub-task `b` — gradle_android_app + gradle_android_library", () => {
	it("populates nodeKind on producer + consumer + plain Soong + Make modules", async () => {
		await write(
			"vendor/quest/QuestAbout/Android.bp",
			`gradle_android_app {
				name: "QuestAbout",
				gradle_libs: ["PINpadSDK"],
				srcs: ["src/main/AndroidManifest.xml"],
			}`,
		);
		await write(
			"vendor/quest/PINpadSDK/Android.bp",
			`gradle_android_library {
				name: "PINpadSDK",
				gradle_libs: ["CommonUI"],
				srcs: ["src/main/kotlin/X.kt"],
			}`,
		);
		await write("vendor/quest/CommonUI/Android.bp", `gradle_android_library { name: "CommonUI" }`);
		await write("vendor/cc/Android.bp", `cc_library_static { name: "libcc" }`);
		await write(
			"vendor/mkonly/Android.mk",
			"include $(CLEAR_VARS)\nLOCAL_MODULE := libfromMk\ninclude $(BUILD_SHARED_LIBRARY)\n",
		);

		const index = fakeIndex([
			bpModule("QuestAbout", "vendor/quest/QuestAbout/Android.bp", "gradle_android_app"),
			bpModule("PINpadSDK", "vendor/quest/PINpadSDK/Android.bp", "gradle_android_library"),
			bpModule("CommonUI", "vendor/quest/CommonUI/Android.bp", "gradle_android_library"),
			bpModule("libcc", "vendor/cc/Android.bp", "cc_library_static"),
			mkModule("libfromMk", "vendor/mkonly/Android.mk"),
		]);
		const graph = await buildBuildGraph(root, index);

		expect(graph.byName.get("QuestAbout")?.module.nodeKind).toBe("soong-gradle-app");
		expect(graph.byName.get("PINpadSDK")?.module.nodeKind).toBe("soong-gradle-library");
		expect(graph.byName.get("CommonUI")?.module.nodeKind).toBe("soong-gradle-library");
		expect(graph.byName.get("libcc")?.module.nodeKind).toBe("soong");
		expect(graph.byName.get("libfromMk")?.module.nodeKind).toBe("make");
	});

	it("findReverseDeps traverses gradle_libs edges (no special-case code)", async () => {
		await write("a/QuestAbout/Android.bp", `gradle_android_app { name: "QuestAbout", gradle_libs: ["PINpadSDK"] }`);
		await write("a/PINpadSDK/Android.bp", `gradle_android_library { name: "PINpadSDK", gradle_libs: ["CommonUI"] }`);
		await write("a/CommonUI/Android.bp", `gradle_android_library { name: "CommonUI" }`);
		const index = fakeIndex([
			bpModule("QuestAbout", "a/QuestAbout/Android.bp", "gradle_android_app"),
			bpModule("PINpadSDK", "a/PINpadSDK/Android.bp", "gradle_android_library"),
			bpModule("CommonUI", "a/CommonUI/Android.bp", "gradle_android_library"),
		]);
		const graph = await buildBuildGraph(root, index);

		// CommonUI is reverse-depended on by PINpadSDK directly and QuestAbout transitively.
		const revs = findReverseDeps(graph, "CommonUI")
			.map(m => m.name)
			.sort();
		expect(revs).toEqual(["PINpadSDK", "QuestAbout"]);

		// PINpadSDK is reverse-depended on by QuestAbout directly.
		expect(findReverseDeps(graph, "PINpadSDK").map(m => m.name)).toEqual(["QuestAbout"]);
	});

	it("findSourceOwners on a gradle_android_library module is unchanged", async () => {
		await write(
			"sdk/PINpadSDK/Android.bp",
			`gradle_android_library {
				name: "PINpadSDK",
				srcs: ["src/main/kotlin/PinPad.kt"],
			}`,
		);
		const index = fakeIndex([bpModule("PINpadSDK", "sdk/PINpadSDK/Android.bp", "gradle_android_library")]);
		const graph = await buildBuildGraph(root, index);
		expect(findSourceOwners(graph, "sdk/PINpadSDK/src/main/kotlin/PinPad.kt").map(m => m.name)).toEqual([
			"PINpadSDK",
		]);
	});
});
