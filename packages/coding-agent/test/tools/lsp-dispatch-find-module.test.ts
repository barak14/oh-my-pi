/**
 * Dispatch-layer tests for `lsp find_module`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { resetBpIndexCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/android-bp/index-cache";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-fm-"));
});

afterEach(async () => {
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

describe("lsp dispatch — find_module", () => {
	it("resolves a bp module name to its file:line:col with type tag", async () => {
		await write(
			"frameworks/native/services/Android.bp",
			'cc_library_static {\n    name: "libfoo",\n    srcs: ["foo.cpp"],\n}\ncc_binary {\n    name: "barbin",\n    srcs: ["bar.cpp"],\n}\n',
		);
		const result = await toolFor().execute("fm-1", {
			action: "find_module",
			symbol: "libfoo",
		});
		const text = asText(result);
		expect(text).toContain("[find_module] libfoo");
		expect(text).toContain("Android.bp:1");
		expect(text).toContain("[bp/cc_library_static]");
		expect(result.details?.success).toBe(true);
	});

	it("resolves a second module in the same file at its own line", async () => {
		await write(
			"frameworks/native/services/Android.bp",
			'cc_library_static {\n    name: "libfoo",\n    srcs: ["foo.cpp"],\n}\ncc_binary {\n    name: "barbin",\n    srcs: ["bar.cpp"],\n}\n',
		);
		const result = await toolFor().execute("fm-2", {
			action: "find_module",
			symbol: "barbin",
		});
		const text = asText(result);
		expect(text).toContain("[find_module] barbin");
		expect(text).toContain("Android.bp:5");
		expect(text).toContain("[bp/cc_binary]");
		expect(result.details?.success).toBe(true);
	});

	it("returns not-found for an unknown module", async () => {
		await write("Android.bp", 'cc_library { name: "libonly", srcs: [] }\n');
		const result = await toolFor().execute("fm-3", {
			action: "find_module",
			symbol: "missing",
		});
		const text = asText(result);
		expect(text).toContain("[find_module] missing — not found");
		expect(result.details?.success).toBe(false);
	});

	it("rejects missing symbol", async () => {
		const result = await toolFor().execute("fm-4", {
			action: "find_module",
		});
		const text = asText(result);
		expect(text).toContain("Error: action=find_module requires");
		expect(result.details?.success).toBe(false);
	});
});
