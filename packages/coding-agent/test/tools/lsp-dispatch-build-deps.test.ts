/**
 * Dispatch-layer tests for `lsp build_deps`.
 *
 * Builds a temp Android.bp with three modules in a static_libs chain:
 *   libleaf  ←  libmid  ←  libtop
 * Then asserts depth=2 walks both transitive ancestors with edge-kind tags.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { resetBpIndexCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/index-cache";
import { resetBuildGraphCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/build-graph/index-cache";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-bd-"));
});

afterEach(async () => {
	resetBuildGraphCache(cwd);
	resetBpIndexCache(cwd);
	await fs.rm(cwd, { recursive: true, force: true });
});

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

async function buildChain(): Promise<void> {
	await write(
		"Android.bp",
		[
			"cc_library_static {",
			'    name: "libleaf",',
			'    srcs: ["leaf.cpp"],',
			"}",
			"cc_library_static {",
			'    name: "libmid",',
			'    srcs: ["mid.cpp"],',
			'    static_libs: ["libleaf"],',
			"}",
			"cc_binary {",
			'    name: "libtop",',
			'    srcs: ["top.cpp"],',
			'    static_libs: ["libmid"],',
			"}",
			"",
		].join("\n"),
	);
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

describe("lsp dispatch — build_deps", () => {
	it("walks transitive reverse-deps two hops with static edge-kind tags", async () => {
		await buildChain();
		const result = await toolFor().execute("bd-1", {
			action: "build_deps",
			symbol: "libleaf",
			depth: 2,
		});
		const text = asText(result);
		expect(text).toContain("[build_deps] libleaf (depth=2)");
		expect(text).toContain("[static] libmid");
		expect(text).toContain("[static] libtop");
		expect(text).toContain("(via libleaf)");
		expect(text).toContain("(via libmid)");
		expect(result.details?.success).toBe(true);
	});

	it("clamps depth=1 to one hop only", async () => {
		await buildChain();
		const result = await toolFor().execute("bd-2", {
			action: "build_deps",
			symbol: "libleaf",
			depth: 1,
		});
		const text = asText(result);
		expect(text).toContain("[build_deps] libleaf (depth=1)");
		expect(text).toContain("[static] libmid");
		expect(text).not.toContain("libtop");
		expect(result.details?.success).toBe(true);
	});

	it("emits the no-reverse-deps line for a leaf-of-the-graph module", async () => {
		await buildChain();
		const result = await toolFor().execute("bd-3", {
			action: "build_deps",
			symbol: "libtop",
		});
		const text = asText(result);
		expect(text).toContain("[build_deps] libtop");
		expect(text).toContain("reverse deps: none");
		expect(result.details?.success).toBe(true);
	});

	it("rejects missing symbol", async () => {
		const result = await toolFor().execute("bd-4", {
			action: "build_deps",
		});
		const text = asText(result);
		expect(text).toContain("Error: action=build_deps requires");
		expect(result.details?.success).toBe(false);
	});
});
