/**
 * Dispatch-layer tests for `lsp sepolicy_analyze`.
 *
 * Builds a synthetic AOSP-shape with `system/sepolicy/foo.te`, sends a
 * raw avc denial via `text`, and asserts the dispatcher walks
 * discoverSepolicyRoots → getOrBuildSepolicyIndex → parseDenialLog →
 * analyzeDenial and renders the resulting facets.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { resetSepolicyIndexCache } from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/index-cache";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disp-sepolicy-"));
});

afterEach(async () => {
	resetSepolicyIndexCache(cwd);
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

describe("lsp dispatch — sepolicy_analyze", () => {
	it("analyzes a denial and emits the directAllow facet plus matched similar rule", async () => {
		await write("system/sepolicy/foo.te", "allow foo_domain bar_type:file read;\n");
		const result = await toolFor().execute("sepolicy-1", {
			action: "sepolicy_analyze",
			text: "avc: denied { read } for scontext=u:r:foo_domain:s0 tcontext=u:object_r:bar_type:s0 tclass=file permissive=0",
		});
		const text = asText(result);
		expect(text).toContain("[sepolicy_analyze]");
		expect(text).toContain("directAllow:");
		expect(text).toContain("allow foo_domain bar_type:file read;");
		expect(text).toContain("similarRules");
		expect(text).toContain("foo.te");
		expect(result.details?.success).toBe(true);
	});

	it("emits the not-found hint when no sepolicy roots are discoverable", async () => {
		const result = await toolFor().execute("sepolicy-2", {
			action: "sepolicy_analyze",
			text: "avc: denied { read } for scontext=u:r:foo:s0 tcontext=u:object_r:bar:s0 tclass=file",
		});
		const text = asText(result);
		expect(text).toContain("[sepolicy_analyze] no sepolicy roots discovered");
		expect(text).toContain("OMP_SEPOLICY_ROOT");
		expect(result.details?.success).toBe(false);
	});

	it("rejects missing text parameter", async () => {
		await write("system/sepolicy/foo.te", "allow foo_domain bar_type:file read;\n");
		const result = await toolFor().execute("sepolicy-3", {
			action: "sepolicy_analyze",
		});
		const text = asText(result);
		expect(text).toContain("Error: action=sepolicy_analyze requires");
		expect(result.details?.success).toBe(false);
	});
});
