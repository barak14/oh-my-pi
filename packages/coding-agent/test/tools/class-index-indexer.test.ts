import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildClassIndex } from "@oh-my-pi/pi-coding-agent/lsp/protocol/class-index/indexer";
import type { ClassIndexerConfig } from "@oh-my-pi/pi-coding-agent/lsp/protocol/class-index/types";

let cwd: string;

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

function cfg(overrides: Partial<ClassIndexerConfig> = {}): ClassIndexerConfig {
	return {
		workspaceRoot: cwd,
		indexedRoots: null,
		skipRoots: null,
		...overrides,
	};
}

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-class-index-"));
});

afterEach(async () => {
	if (cwd) await fs.rm(cwd, { recursive: true, force: true });
});

describe("buildClassIndex", () => {
	it("indexes a single Java class under one root", async () => {
		await write(
			"frameworks/base/core/java/android/hardware/camera2/CameraManager.java",
			`package android.hardware.camera2;\npublic class CameraManager {}`,
		);
		const idx = await buildClassIndex(cfg());
		expect(idx.byFqn.get("android.hardware.camera2.CameraManager")?.[0]).toMatchObject({
			fqn: "android.hardware.camera2.CameraManager",
			simpleName: "CameraManager",
			packageName: "android.hardware.camera2",
			file: "frameworks/base/core/java/android/hardware/camera2/CameraManager.java",
			kind: "class",
			language: "java",
		});
		expect(idx.stats.filesScanned).toBe(1);
		expect(idx.stats.typesIndexed).toBe(1);
	});

	it("indexes a Kotlin file's top-level class", async () => {
		await write("vendor/myapp/src/main/kotlin/com/quest/App.kt", `package com.quest\nclass App`);
		const idx = await buildClassIndex(cfg());
		expect(idx.byFqn.get("com.quest.App")?.[0]).toMatchObject({
			simpleName: "App",
			kind: "class",
			language: "kotlin",
		});
	});

	it("walks two indexed roots concurrently and tags each entry with its rootLabel", async () => {
		await write("vendor/quest/quest-apps/MyApp/src/main/kotlin/com/quest/MyApp.kt", `package com.quest\nclass MyApp`);
		await write(
			"frameworks/base/core/java/android/hardware/camera2/CameraManager.java",
			`package android.hardware.camera2;\npublic class CameraManager {}`,
		);
		const idx = await buildClassIndex(cfg({ indexedRoots: ["vendor/quest/quest-apps/MyApp", "frameworks/base"] }));
		expect(idx.byFqn.get("com.quest.MyApp")?.[0]?.rootLabel).toBe("vendor/quest/quest-apps/MyApp");
		expect(idx.byFqn.get("android.hardware.camera2.CameraManager")?.[0]?.rootLabel).toBe("frameworks/base");
	});

	it("handles same-FQN collisions across roots (both kept, distinct rootLabels)", async () => {
		await write("tree-a/com/foo/Same.java", `package com.foo;\npublic class Same {}`);
		await write("tree-b/com/foo/Same.java", `package com.foo;\npublic class Same {}`);
		const idx = await buildClassIndex(cfg({ indexedRoots: ["tree-a", "tree-b"] }));
		const matches = idx.byFqn.get("com.foo.Same") ?? [];
		expect(matches.map(m => m.rootLabel).sort()).toEqual(["tree-a", "tree-b"]);
	});

	it("indexes multiple top-level decls in a single Java file", async () => {
		await write("x/Combined.java", `package x;\npublic class A {}\npublic interface B {}\npublic enum C { X }`);
		const idx = await buildClassIndex(cfg());
		expect([...idx.byFqn.keys()].sort()).toEqual(["x.A", "x.B", "x.C"]);
	});

	it("co-indexes .java and .kt under the same root", async () => {
		await write("a/J.java", `package a;\npublic class J {}`);
		await write("a/K.kt", `package a\nclass K`);
		const idx = await buildClassIndex(cfg());
		expect(idx.byFqn.get("a.J")?.[0]?.language).toBe("java");
		expect(idx.byFqn.get("a.K")?.[0]?.language).toBe("kotlin");
	});

	it("honours skipRoots", async () => {
		await write("a/build/Generated.java", `package a;\npublic class Generated {}`);
		await write("a/keep/Real.java", `package a;\npublic class Real {}`);
		const idx = await buildClassIndex(cfg({ skipRoots: ["a/build"] }));
		expect(idx.byFqn.has("a.Generated")).toBe(false);
		expect(idx.byFqn.has("a.Real")).toBe(true);
	});

	it("excludes files outside indexedRoots", async () => {
		await write("vendor/quest/A.java", `package vq;\npublic class A {}`);
		await write("external/Out.java", `package ex;\npublic class Out {}`);
		const idx = await buildClassIndex(cfg({ indexedRoots: ["vendor/quest"] }));
		expect(idx.byFqn.has("vq.A")).toBe(true);
		expect(idx.byFqn.has("ex.Out")).toBe(false);
	});

	it("counts a function-only Kotlin file as scanned but indexes no types", async () => {
		await write("x/Helpers.kt", `package x\nfun help() {}\nfun other() {}`);
		const idx = await buildClassIndex(cfg());
		expect(idx.stats.filesScanned).toBe(1);
		expect(idx.stats.typesIndexed).toBe(0);
	});

	it("populates bySimpleName for short-name lookups", async () => {
		await write("x/A.java", `package x;\npublic class A {}`);
		const idx = await buildClassIndex(cfg());
		expect(idx.bySimpleName.get("A")?.[0]?.fqn).toBe("x.A");
	});

	it("sorts entries by file alphabetical then line ascending", async () => {
		await write("a/Z.java", `package a;\nclass Z {}`);
		await write("a/A.java", `package a;\nclass A {}\nclass B {}`);
		const idx = await buildClassIndex(cfg());
		expect(idx.entries.map(e => `${e.file}:${e.line}`)).toEqual(["a/A.java:2", "a/A.java:3", "a/Z.java:2"]);
	});

	it("counts missing indexedRoots in stats.rootsSkipped", async () => {
		await write("real/A.java", `package r;\npublic class A {}`);
		const idx = await buildClassIndex(cfg({ indexedRoots: ["real", "missing-dir"] }));
		expect(idx.stats.rootsSkipped).toBe(1);
		expect(idx.byFqn.has("r.A")).toBe(true);
	});
});
