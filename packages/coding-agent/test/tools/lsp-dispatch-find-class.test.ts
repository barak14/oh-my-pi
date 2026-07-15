/**
 * Dispatch-layer tests for `lsp find_class`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { resetClassIndexCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/class-index/index-cache";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-fc-"));
});

afterEach(async () => {
	resetClassIndexCache(cwd);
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

describe("lsp dispatch — find_class", () => {
	it("resolves a Java FQN to file:line:col with kind tag", async () => {
		await write(
			"frameworks/base/core/java/android/hardware/camera2/CameraManager.java",
			"package android.hardware.camera2;\npublic class CameraManager {}\n",
		);
		const result = await toolFor().execute("fc-1", {
			action: "find_class",
			symbol: "android.hardware.camera2.CameraManager",
		});
		const text = asText(result);
		expect(text).toContain("[find_class] android.hardware.camera2.CameraManager — unique match");
		expect(text).toContain("CameraManager.java:2:");
		expect(text).toContain("[class]");
		expect(text).toContain("android.hardware.camera2.CameraManager");
		expect(result.details?.success).toBe(true);
	});

	it("resolves a Kotlin class via short name", async () => {
		await write("vendor/quest/MyApp.kt", "package com.quest\nclass MyApp\n");
		const result = await toolFor().execute("fc-2", {
			action: "find_class",
			symbol: "MyApp",
		});
		const text = asText(result);
		expect(text).toContain("[find_class] MyApp");
		expect(text).toContain("MyApp.kt:2");
		expect(text).toContain("com.quest.MyApp");
		expect(result.details?.success).toBe(true);
	});

	it("returns not-found for an unknown symbol", async () => {
		await write("src/Foo.java", "package x;\npublic class Foo {}\n");
		const result = await toolFor().execute("fc-3", {
			action: "find_class",
			symbol: "DoesNotExist",
		});
		const text = asText(result);
		expect(text).toContain("[find_class] DoesNotExist — not found");
		expect(result.details?.success).toBe(false);
	});

	it("rejects missing symbol", async () => {
		const result = await toolFor().execute("fc-4", {
			action: "find_class",
		});
		const text = asText(result);
		expect(text).toContain("Error: action=find_class requires");
		expect(result.details?.success).toBe(false);
	});
});
