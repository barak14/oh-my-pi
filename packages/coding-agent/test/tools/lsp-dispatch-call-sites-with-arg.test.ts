/**
 * Dispatch-layer tests for `lsp call_sites_with_arg`.
 *
 * Drives `LspTool.execute` end-to-end against a real on-disk TS workspace
 * (Phase 2 module is the leaf — these tests defend the dispatcher branch
 * itself: schema gate, error handling, render shape).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { _clearProgramCacheForTests } from "@oh-my-pi/pi-coding-agent/lsp/call-sites-with-arg";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-cswa-"));
	_clearProgramCacheForTests();
});

afterEach(async () => {
	_clearProgramCacheForTests();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

async function buildTsWorkspace(): Promise<void> {
	await write(
		"tsconfig.json",
		JSON.stringify({
			compilerOptions: {
				target: "ES2020",
				module: "CommonJS",
				strict: false,
				noEmit: true,
				moduleResolution: "node",
			},
			include: ["src/**/*.ts"],
		}),
	);
	await write("src/lib.ts", "export function fetchPath(p: string): void {}\n");
	await write("src/a.ts", "import { fetchPath } from './lib';\nexport function a() { fetchPath('/users'); }\n");
	await write("src/b.ts", "import { fetchPath } from './lib';\nexport function b() { fetchPath('/groups'); }\n");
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

describe("lsp dispatch — call_sites_with_arg", () => {
	it("returns hits for both call sites with their literal arg values", async () => {
		await buildTsWorkspace();
		const result = await toolFor().execute("cswa-1", {
			action: "call_sites_with_arg",
			symbol: "fetchPath",
			arg_index: 0,
		});
		const text = asText(result);
		expect(text).toContain("[call_sites_with_arg] fetchPath arg=0");
		expect(text).toContain("src/a.ts");
		expect(text).toContain("'/users'");
		expect(text).toContain("src/b.ts");
		expect(text).toContain("'/groups'");
		expect(result.details?.success).toBe(true);
	});

	it("rejects when symbol is missing", async () => {
		await buildTsWorkspace();
		const result = await toolFor().execute("cswa-2", {
			action: "call_sites_with_arg",
			arg_index: 0,
		});
		const text = asText(result);
		expect(text).toContain("Error: action=call_sites_with_arg requires");
		expect(result.details?.success).toBe(false);
	});

	it("rejects when arg_index is missing", async () => {
		await buildTsWorkspace();
		const result = await toolFor().execute("cswa-3", {
			action: "call_sites_with_arg",
			symbol: "fetchPath",
		});
		const text = asText(result);
		expect(text).toContain("Error: action=call_sites_with_arg requires");
		expect(result.details?.success).toBe(false);
	});

	it("applies value_filter to narrow hits", async () => {
		await buildTsWorkspace();
		const result = await toolFor().execute("cswa-4", {
			action: "call_sites_with_arg",
			symbol: "fetchPath",
			arg_index: 0,
			value_filter: "/users",
		});
		const text = asText(result);
		expect(text).toContain("'/users'");
		expect(text).not.toContain("'/groups'");
		expect(result.details?.success).toBe(true);
	});
});
