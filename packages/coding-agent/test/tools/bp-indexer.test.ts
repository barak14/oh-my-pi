import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModuleIndex } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/indexer";

let cwd: string;

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bp-indexer-"));
});

afterEach(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

describe("buildModuleIndex", () => {
	it("indexes Android.bp under indexedRoots", async () => {
		await write("vendor/quest/keypad/Android.bp", `cc_library_static { name: "libkeypad" }\n`);
		const index = await buildModuleIndex({
			workspaceRoot: cwd,
			indexedRoots: ["vendor/quest"],
			skipRoots: null,
		});
		expect(index.byName.has("libkeypad")).toBe(true);
		expect(index.byName.get("libkeypad")?.source).toBe("bp");
	});

	it("indexes Android.mk and records the BUILD_<TYPE> stem as `type`", async () => {
		await write(
			"vendor/quest/ril/Android.mk",
			["include $(CLEAR_VARS)", "LOCAL_MODULE := libquest-ril", "include $(BUILD_SHARED_LIBRARY)"].join("\n"),
		);
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.byName.get("libquest-ril")?.source).toBe("mk");
		expect(index.byName.get("libquest-ril")?.type).toBe("SHARED_LIBRARY");
	});

	it("excludes modules under skipRoots", async () => {
		await write("vendor/quest/Android.bp", `cc_library_static { name: "libin" }\n`);
		await write("kernel/Android.bp", `cc_library_static { name: "libout" }\n`);
		const index = await buildModuleIndex({
			workspaceRoot: cwd,
			indexedRoots: null,
			skipRoots: ["kernel"],
		});
		expect(index.byName.has("libin")).toBe(true);
		expect(index.byName.has("libout")).toBe(false);
	});

	it("excludes modules outside any indexedRoot", async () => {
		await write("vendor/quest/Android.bp", `cc_library_static { name: "libin" }\n`);
		await write("external/Android.bp", `cc_library_static { name: "libout" }\n`);
		const index = await buildModuleIndex({
			workspaceRoot: cwd,
			indexedRoots: ["vendor/quest"],
			skipRoots: null,
		});
		expect(index.byName.has("libin")).toBe(true);
		expect(index.byName.has("libout")).toBe(false);
	});

	it("preserves the custom Soong plugin module type unchanged", async () => {
		await write("vendor/quest/QuestAbout/Android.bp", `gradle_android_app { name: "QuestAbout" }\n`);
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.byName.get("QuestAbout")?.type).toBe("gradle_android_app");
	});

	it("populates nodeKind for every entry (sub-task `b` discriminator)", async () => {
		await write("a/Android.bp", `cc_library_static { name: "libcc" }\n`);
		await write("a/QuestAbout/Android.bp", `gradle_android_app { name: "QuestAbout" }\n`);
		await write("a/PINpadSDK/Android.bp", `gradle_android_library { name: "PINpadSDK" }\n`);
		await write(
			"a/Android.mk",
			"include $(CLEAR_VARS)\nLOCAL_MODULE := libfromMk\ninclude $(BUILD_SHARED_LIBRARY)\n",
		);
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.byName.get("libcc")?.nodeKind).toBe("soong");
		expect(index.byName.get("QuestAbout")?.nodeKind).toBe("soong-gradle-app");
		expect(index.byName.get("PINpadSDK")?.nodeKind).toBe("soong-gradle-library");
		expect(index.byName.get("libfromMk")?.nodeKind).toBe("make");
	});

	it("counts bp / mk files separately in stats", async () => {
		await write("a/Android.bp", `cc_library_static { name: "lib1" }\n`);
		await write("b/Android.bp", `cc_library_static { name: "lib2" }\n`);
		await write("c/Android.mk", "include $(CLEAR_VARS)\nLOCAL_MODULE := mk1\ninclude $(BUILD_SHARED_LIBRARY)\n");
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.stats.bpFiles).toBe(2);
		expect(index.stats.mkFiles).toBe(1);
		expect(index.stats.modules).toBe(3);
	});

	it("records duplicates when the same module name appears in multiple files", async () => {
		await write("a/Android.bp", `cc_library_static { name: "shared-name" }\n`);
		await write("b/Android.bp", `cc_library_static { name: "shared-name" }\n`);
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.byName.has("shared-name")).toBe(true);
		const dups = index.duplicates.get("shared-name");
		expect(dups?.length).toBe(2);
	});

	it("returns an empty index when no Android.bp / Android.mk files are present", async () => {
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.entries).toEqual([]);
		expect(index.stats.modules).toBe(0);
	});

	it("handles a missing indexed root gracefully (rootsSkipped > 0, no error)", async () => {
		await write("vendor/quest/Android.bp", `cc_library_static { name: "libin" }\n`);
		const index = await buildModuleIndex({
			workspaceRoot: cwd,
			indexedRoots: ["vendor/quest", "does-not-exist"],
			skipRoots: null,
		});
		expect(index.diagnostics.filter(d => d.severity === "error")).toHaveLength(0);
		expect(index.stats.rootsSkipped).toBe(1);
	});

	it("co-locates bp + mk modules in the same workspace", async () => {
		await write("a/Android.bp", `cc_library_static { name: "libbp" }\n`);
		await write("a/Android.mk", "include $(CLEAR_VARS)\nLOCAL_MODULE := libmk\ninclude $(BUILD_SHARED_LIBRARY)\n");
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.byName.get("libbp")?.source).toBe("bp");
		expect(index.byName.get("libmk")?.source).toBe("mk");
	});

	it("sorts entries by file then line", async () => {
		await write(
			"a/Android.bp",
			`cc_library_static { name: "first", srcs: ["a.cpp"] }\n` +
				`cc_library_static { name: "second", srcs: ["b.cpp"] }\n`,
		);
		await write("b/Android.bp", `cc_library_static { name: "third" }\n`);
		const index = await buildModuleIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.entries.map(e => e.name)).toEqual(["first", "second", "third"]);
	});
});
