/**
 * Dispatch-layer tests for `lsp find_service`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { resetServiceIndexCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/services/index-cache";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-fs-"));
});

afterEach(async () => {
	resetServiceIndexCache(cwd);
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

describe("lsp dispatch — find_service", () => {
	it("returns the rc definition with binary path", async () => {
		await write(
			"frameworks/av/media/mediaserver/mediaserver.rc",
			"service media /system/bin/mediaserver\n    class main\n",
		);
		await write(
			"frameworks/av/media/mediaserver/Android.bp",
			'cc_binary { name: "mediaserver", srcs: ["main_mediaserver.cpp"] }\n',
		);
		await write(
			"frameworks/av/media/mediaserver/main_mediaserver.cpp",
			'int main() { sm->addService(String16("media"), service); }\n',
		);
		const result = await toolFor().execute("svc-1", {
			action: "find_service",
			symbol: "media",
		});
		const text = asText(result);
		expect(text).toContain("[find_service] media");
		expect(text).toContain("mediaserver.rc:1");
		expect(text).toContain("/system/bin/mediaserver");
		expect(text).toContain("registrations");
		expect(result.details?.success).toBe(true);
	});

	it("emits notes when neither rc nor vintf nor registrations match", async () => {
		const result = await toolFor().execute("svc-2", {
			action: "find_service",
			symbol: "no_such_service",
		});
		const text = asText(result);
		expect(text).toContain("[find_service] no_such_service");
		expect(text).toContain("definitions: none");
		expect(result.details?.success).toBe(false);
	});

	it("rejects missing symbol", async () => {
		const result = await toolFor().execute("svc-3", {
			action: "find_service",
		});
		const text = asText(result);
		expect(text).toContain("Error: action=find_service requires");
		expect(result.details?.success).toBe(false);
	});
});
