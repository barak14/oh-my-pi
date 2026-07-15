/**
 * Contract: when the writethrough surfaces a non-empty FileDiagnosticsResult,
 * the edit modes must include the formatted diagnostics in their visible
 * `content[0].text` so the agent loop sees them. Without this wiring the
 * data ends up only in `details.diagnostics`, which is consumed exclusively
 * by the human-facing TUI renderer.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type ExecuteHashlineSingleOptions,
	executeHashlineSingle,
	recordFileSnapshot,
} from "@oh-my-pi/pi-coding-agent/edit";
import type { FileDiagnosticsResult } from "@oh-my-pi/pi-coding-agent/lsp";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
});

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "edit-diag-content-"));
});

afterEach(async () => {
	await fs.rm(tempDir, { recursive: true, force: true });
});

function makeSession(): ToolSession {
	return { cwd: tempDir, settings: Settings.isolated() } as ToolSession;
}

function makeOptions(
	session: ToolSession,
	input: string,
	diagnostics: FileDiagnosticsResult | undefined,
): ExecuteHashlineSingleOptions {
	return {
		session,
		input,
		writethrough: async (targetPath, content) => {
			await Bun.write(targetPath, content);
			return diagnostics;
		},
		beginDeferredDiagnosticsForPath: () => ({
			onDeferredDiagnostics: () => {},
			signal: new AbortController().signal,
			finalize: () => {},
		}),
	};
}

function getText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content[0]?.type === "text" ? (result.content[0].text ?? "") : "";
}

// Seed `a.ts`, mint its content-hash tag the way `read`/`search` do, and anchor
// the hashline section on it. The patcher requires `[path#tag]`; an absent or
// stale tag is rejected before any edit lands.
async function runDiagnosticsEdit(diagnostics: FileDiagnosticsResult | undefined): Promise<string> {
	const session = makeSession();
	const filePath = path.join(tempDir, "a.ts");
	await Bun.write(filePath, "const x = 1;\n");
	const tag = await recordFileSnapshot(session, filePath);
	if (!tag) throw new Error("failed to record snapshot tag for a.ts");
	const input = `[a.ts#${tag}]\nPUT >$:\n+const y = 2;\n`;
	return getText(await executeHashlineSingle(makeOptions(session, input, diagnostics)));
}

describe("edit content text — diagnostics wiring", () => {
	it("includes own-file diagnostics in content text after a hashline edit", async () => {
		const text = await runDiagnosticsEdit({
			messages: ["a.ts:2:1 [error] [typescript] Bogus error. (9999)"],
			summary: "1 error(s)",
			errored: true,
		});

		expect(text).toContain("Diagnostics: 1 error(s)");
		expect(text).toContain("Bogus error. (9999)");
	});

	it("includes importer diagnostics section when fan-out surfaced anything", async () => {
		const text = await runDiagnosticsEdit({
			messages: [],
			summary: "OK",
			errored: false,
			importers: [
				{
					file: "src/consumer.ts",
					messages: [
						"src/consumer.ts:42:1 [error] [typescript] Type 'string' is not assignable to type 'number'. (2322)",
					],
					errored: true,
				},
			],
		});

		expect(text).toContain("Importer diagnostics:");
		expect(text).toContain("src/consumer.ts (error):");
		expect(text).toContain("Type 'string' is not assignable to type 'number'. (2322)");
	});

	it("includes a clean confirmation when summary is non-empty but messages are empty", async () => {
		const text = await runDiagnosticsEdit({
			messages: [],
			summary: "OK (3 pre-existing suppressed)",
			errored: false,
			suppressedCount: 3,
		});

		expect(text).toContain("Diagnostics: OK (3 pre-existing suppressed)");
	});

	it("emits no diagnostic block when writethrough returned undefined", async () => {
		const text = await runDiagnosticsEdit(undefined);

		expect(text).not.toContain("Diagnostics:");
		expect(text).not.toContain("Importer diagnostics:");
	});
});
