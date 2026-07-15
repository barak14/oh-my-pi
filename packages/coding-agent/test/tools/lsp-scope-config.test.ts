import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	_resetLegacyConfigWarningForTests,
	loadScopeOverride,
	warnLegacyScopeConfigOnce,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/scope-config";
import * as piUtils from "@oh-my-pi/pi-utils";

let cwd: string;

async function writeFile(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, body, "utf8");
}

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-scope-cfg-"));
	_resetLegacyConfigWarningForTests();
});

afterEach(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("loadScopeOverride", () => {
	it("returns null when no scope file is present", async () => {
		expect(await loadScopeOverride(cwd)).toBeNull();
	});

	it("reads .omp/scope.yaml when present", async () => {
		await writeFile(
			".omp/scope.yaml",
			`indexedRoots:\n  - vendor/quest\n  - device/quest\nskipRoots:\n  - external\n  - prebuilts\ntouchPoints: []\n`,
		);
		const cfg = await loadScopeOverride(cwd);
		expect(cfg).not.toBeNull();
		expect(cfg?.indexedRoots).toEqual(["vendor/quest", "device/quest"]);
		expect(cfg?.skipRoots).toEqual(["external", "prebuilts"]);
		expect(cfg?.touchPoints).toEqual([]);
	});

	it("omits fields the YAML doesn't declare (no implicit defaults)", async () => {
		await writeFile(".omp/scope.yaml", `skipRoots:\n  - external\n`);
		const cfg = await loadScopeOverride(cwd);
		expect(cfg?.skipRoots).toEqual(["external"]);
		expect(cfg?.indexedRoots).toBeUndefined();
		expect(cfg?.touchPoints).toBeUndefined();
	});

	it("returns null on malformed YAML rather than crashing", async () => {
		await writeFile(".omp/scope.yaml", `not: valid: yaml: [unbalanced\n`);
		const cfg = await loadScopeOverride(cwd);
		expect(cfg).toBeNull();
	});

	it("filters out non-string array entries quietly", async () => {
		await writeFile(".omp/scope.yaml", `indexedRoots:\n  - vendor/quest\n  - 42\n  - true\n  - other/path\n`);
		const cfg = await loadScopeOverride(cwd);
		expect(cfg?.indexedRoots).toEqual(["vendor/quest", "other/path"]);
	});

	it("returns null when YAML parses to a non-object (e.g. just a string)", async () => {
		await writeFile(".omp/scope.yaml", `"just a string"\n`);
		const cfg = await loadScopeOverride(cwd);
		expect(cfg).toBeNull();
	});

	it("does NOT read .iolaus/scope.yaml even when present", async () => {
		await writeFile(".iolaus/scope.yaml", `indexedRoots:\n  - legacy/root\n`);
		const cfg = await loadScopeOverride(cwd);
		expect(cfg).toBeNull();
	});
});

describe("warnLegacyScopeConfigOnce", () => {
	it("warns once when .iolaus/scope.yaml shadows missing .omp/scope.yaml", async () => {
		await writeFile(".iolaus/scope.yaml", `indexedRoots: []\n`);
		const messages: Array<{ msg: string; ctx: unknown }> = [];
		const spy = vi.spyOn(piUtils.logger, "warn").mockImplementation(((msg: string, ctx?: unknown) => {
			messages.push({ msg, ctx });
		}) as typeof piUtils.logger.warn);
		try {
			warnLegacyScopeConfigOnce(cwd);
			warnLegacyScopeConfigOnce(cwd);
			warnLegacyScopeConfigOnce(cwd);
			expect(messages).toHaveLength(1);
			expect(messages[0].msg).toContain(".iolaus/scope.yaml");
			expect(messages[0].msg).toContain("does NOT read");
			expect(messages[0].msg).toContain("Migrate with");
			// One line — no embedded newlines.
			expect(messages[0].msg).not.toContain("\n");
		} finally {
			spy.mockRestore();
		}
	});

	it("does not warn when .omp/scope.yaml exists alongside .iolaus/scope.yaml", async () => {
		await writeFile(".iolaus/scope.yaml", `indexedRoots: []\n`);
		await writeFile(".omp/scope.yaml", `indexedRoots: []\n`);
		const messages: string[] = [];
		const spy = vi.spyOn(piUtils.logger, "warn").mockImplementation(((msg: string) => {
			messages.push(msg);
		}) as typeof piUtils.logger.warn);
		try {
			warnLegacyScopeConfigOnce(cwd);
			expect(messages).toEqual([]);
		} finally {
			spy.mockRestore();
		}
	});

	it("does not warn when no .iolaus/scope.yaml is present", async () => {
		const messages: string[] = [];
		const spy = vi.spyOn(piUtils.logger, "warn").mockImplementation(((msg: string) => {
			messages.push(msg);
		}) as typeof piUtils.logger.warn);
		try {
			warnLegacyScopeConfigOnce(cwd);
			expect(messages).toEqual([]);
		} finally {
			spy.mockRestore();
		}
	});

	it("loadScopeOverride triggers the legacy warn path on the shadow case", async () => {
		await writeFile(".iolaus/scope.yaml", `indexedRoots: []\n`);
		const messages: string[] = [];
		const spy = vi.spyOn(piUtils.logger, "warn").mockImplementation(((msg: string) => {
			messages.push(msg);
		}) as typeof piUtils.logger.warn);
		try {
			expect(await loadScopeOverride(cwd)).toBeNull();
			expect(messages).toHaveLength(1);
			expect(messages[0]).toContain(".iolaus/scope.yaml");
		} finally {
			spy.mockRestore();
		}
	});
});
