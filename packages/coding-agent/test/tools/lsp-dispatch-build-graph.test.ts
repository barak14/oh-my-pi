/**
 * Dispatch-layer tests for `lsp build_graph` (Wave 5 / A3.4 sub-task `f`).
 *
 * Constructs synthetic Android.bp / build.gradle workspaces and verifies the
 * forward multi-kind walk: per-kind filtering, depth cap, maven cross-cut,
 * and Gradle source resolution.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { resetBpIndexCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/index-cache";
import { resetBuildGraphCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/build-graph/index-cache";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-bg-"));
});

afterEach(async () => {
	clearAllForTest();
	resetBuildGraphCache(cwd);
	resetBpIndexCache(cwd);
	await fs.rm(cwd, { recursive: true, force: true });
});

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

function toolFor(): LspTool {
	return new LspTool({ cwd, settings: Settings.isolated() } as ToolSession);
}

function asText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

/**
 * Three-tier chain with mixed link kinds:
 *   libtop --static--> libmid --shared--> libbottom
 *   libtop also has a `header_libs: ["libheader"]` edge.
 */
async function writeMixedChain(): Promise<void> {
	await write(
		"Android.bp",
		[
			"cc_library_static {",
			'    name: "libbottom",',
			'    srcs: ["bottom.cpp"],',
			"}",
			"cc_library_shared {",
			'    name: "libmid",',
			'    srcs: ["mid.cpp"],',
			'    shared_libs: ["libbottom"],',
			"}",
			"cc_library_static {",
			'    name: "libheader",',
			'    srcs: ["header.cpp"],',
			"}",
			"cc_binary {",
			'    name: "libtop",',
			'    srcs: ["top.cpp"],',
			'    static_libs: ["libmid"],',
			'    header_libs: ["libheader"],',
			"}",
			"",
		].join("\n"),
	);
}

describe("lsp dispatch — build_graph", () => {
	it("single-kind walk (static only) skips shared/header edges", async () => {
		await writeMixedChain();
		const result = await toolFor().execute("bg-1", {
			action: "build_graph",
			target: "libtop",
			depth: 2,
			kinds: ["static"],
		});
		const text = asText(result);
		expect(text).toContain("[build_graph] libtop");
		expect(text).toContain("kinds=static");
		expect(text).toContain("[static] libmid");
		expect(text).not.toContain("[shared]");
		expect(text).not.toContain("[header]");
		// libbottom is reached via shared_libs from libmid; with kinds=static it is unreachable.
		expect(text).not.toContain("libbottom");
		expect(result.details?.success).toBe(true);
	});

	it("multi-kind walk (static + shared + header) traverses every requested edge type", async () => {
		await writeMixedChain();
		const result = await toolFor().execute("bg-2", {
			action: "build_graph",
			target: "libtop",
			depth: 2,
			kinds: ["static", "shared", "header"],
		});
		const text = asText(result);
		expect(text).toContain("[static] libmid");
		expect(text).toContain("[shared] libbottom");
		expect(text).toContain("[header] libheader");
		expect(result.details?.success).toBe(true);
	});

	it("default kinds = all seven (no `kinds` passed) emits every edge kind plus an empty maven section when none produced", async () => {
		await writeMixedChain();
		const result = await toolFor().execute("bg-3", {
			action: "build_graph",
			target: "libtop",
			depth: 2,
		});
		const text = asText(result);
		expect(text).toContain("kinds=static,shared,whole_static,header,gradle,maven,source");
		expect(text).toContain("[static] libmid");
		expect(text).toContain("[shared] libbottom");
		expect(text).toContain("[header] libheader");
	});

	it("respects the depth cap (depth=1 stops at direct children)", async () => {
		await writeMixedChain();
		const result = await toolFor().execute("bg-4", {
			action: "build_graph",
			target: "libtop",
			depth: 1,
			kinds: ["static", "shared"],
		});
		const text = asText(result);
		expect(text).toContain("[static] libmid");
		// libbottom would require a second hop through libmid's shared_libs.
		expect(text).not.toContain("libbottom");
		expect(text).toContain("(depth cap reached; result truncated)");
	});

	it("kinds includes maven → cross-cuts produced GAVs and declared deps", async () => {
		await write(
			"vendor/q/about/Android.bp",
			["gradle_android_app {", '    name: "QuestAbout",', '    gradle_libs: ["CommonUI"],', "}", ""].join("\n"),
		);
		await write(
			"vendor/q/about/build.gradle.kts",
			'dependencies {\n\timplementation("androidx.core:core-ktx:1.12.0")\n}\n',
		);
		await write(
			"vendor/q/common-ui/Android.bp",
			[
				"gradle_android_library {",
				'    name: "CommonUI",',
				'    gradle_maven_coord: "com.quest.android:common-ui:1.4.0",',
				"}",
				"",
			].join("\n"),
		);
		await write("vendor/q/common-ui/build.gradle.kts", "dependencies {}\n");

		const result = await toolFor().execute("bg-5", {
			action: "build_graph",
			target: "QuestAbout",
			depth: 2,
			kinds: ["gradle", "maven"],
		});
		const text = asText(result);
		expect(text).toContain("[gradle] CommonUI");
		expect(text).toContain("[maven]:");
		expect(text).toContain("CommonUI → com.quest.android:common-ui:1.4.0");
		expect(text).toContain("QuestAbout declares androidx.core:core-ktx:1.12.0");
	});

	it("kinds includes source → cross-cuts Gradle module + bp consumers for srcs entries", async () => {
		await write("settings.gradle", 'rootProject.name = "demo"\ninclude(":app")\n');
		await write("app/build.gradle", "// app build\n");
		await write("app/src/main/java/AppMain.java", "// app source\n");
		await write(
			"Android.bp",
			[
				"cc_library_static {",
				'    name: "libAppGlue",',
				'    srcs: ["app/src/main/java/AppMain.java"],',
				"}",
				"",
			].join("\n"),
		);

		const result = await toolFor().execute("bg-6", {
			action: "build_graph",
			target: "libAppGlue",
			depth: 1,
			kinds: ["source"],
		});
		const text = asText(result);
		expect(text).toContain("[build_graph] libAppGlue");
		expect(text).toContain("[source]:");
		expect(text).toContain(":app");
		expect(text).toContain("bp consumer: libAppGlue");
	});

	it("rejects missing target", async () => {
		const result = await toolFor().execute("bg-7", {
			action: "build_graph",
		});
		const text = asText(result);
		expect(text).toContain("Error: action=build_graph requires");
		expect(result.details?.success).toBe(false);
	});

	it("returns module-not-found for an unknown target", async () => {
		await writeMixedChain();
		const result = await toolFor().execute("bg-8", {
			action: "build_graph",
			target: "doesNotExist",
			depth: 2,
		});
		const text = asText(result);
		expect(text).toContain("module not found in build graph");
		expect(result.details?.success).toBe(false);
	});
});
