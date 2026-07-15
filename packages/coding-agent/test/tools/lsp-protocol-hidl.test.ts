import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";
import { runProtocol } from "@oh-my-pi/pi-coding-agent/lsp/protocol/protocol-dispatch";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hidl-protocol-"));
	clearAllForTest();
});

afterEach(async () => {
	clearAllForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeHidl(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, body, "utf8");
}

describe("runProtocol hidl declaration", () => {
	it("locates a unique interface by short name", async () => {
		await writeHidl(
			"hardware/interfaces/memtrack/1.0/IMemtrack.hal",
			[
				"package android.hardware.memtrack@1.0;",
				"",
				"interface IMemtrack {",
				"  getMemory(int32_t pid, MemtrackType type)",
				"          generates (MemtrackStatus retval, vec<MemtrackRecord> records);",
				"};",
			].join("\n"),
		);
		const r = await runProtocol({ name: "hidl", mode: "declaration", target: "IMemtrack" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("interface: android.hardware.memtrack@1.0::IMemtrack");
		expect(r.output).toContain("hardware/interfaces/memtrack/1.0/IMemtrack.hal:3:");
		expect(r.output).toContain("methods: 1");
	});

	it("reports the `extends` parent when present", async () => {
		await writeHidl(
			"hardware/interfaces/composer/2.1/IComposer.hal",
			["package android.hardware.graphics.composer@2.1;", "interface IComposer {};"].join("\n"),
		);
		await writeHidl(
			"hardware/interfaces/composer/2.2/IComposer.hal",
			[
				"package android.hardware.graphics.composer@2.2;",
				"import @2.1::IComposer;",
				"interface IComposer extends @2.1::IComposer {};",
			].join("\n"),
		);
		const r = await runProtocol(
			{
				name: "hidl",
				mode: "declaration",
				target: "android.hardware.graphics.composer@2.2::IComposer",
			},
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("interface: android.hardware.graphics.composer@2.2::IComposer");
		expect(r.output).toContain("extends: @2.1::IComposer");
	});

	it("reports ambiguity when the short name spans multiple versions", async () => {
		await writeHidl(
			"hardware/interfaces/composer/2.1/IComposer.hal",
			["package android.hardware.graphics.composer@2.1;", "interface IComposer {};"].join("\n"),
		);
		await writeHidl(
			"hardware/interfaces/composer/2.2/IComposer.hal",
			["package android.hardware.graphics.composer@2.2;", "interface IComposer {};"].join("\n"),
		);
		const r = await runProtocol({ name: "hidl", mode: "declaration", target: "IComposer" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("Ambiguous HIDL name");
		expect(r.output).toContain("android.hardware.graphics.composer@2.1::IComposer");
		expect(r.output).toContain("android.hardware.graphics.composer@2.2::IComposer");
	});

	it("reports a clear miss when the workspace has no .hal files", async () => {
		const r = await runProtocol({ name: "hidl", mode: "declaration", target: "IComposer" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("No HIDL interface named 'IComposer'");
		expect(r.output).toContain("HIDL index is empty");
	});

	it("reports a clear miss when the index is populated but the name is unknown", async () => {
		await writeHidl(
			"hardware/interfaces/memtrack/1.0/IMemtrack.hal",
			["package android.hardware.memtrack@1.0;", "interface IMemtrack {};"].join("\n"),
		);
		const r = await runProtocol({ name: "hidl", mode: "declaration", target: "IGhost" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("No HIDL interface named 'IGhost'");
		expect(r.output).toContain("Scanned 1 .hal file(s); 1 interface(s) indexed.");
	});

	it("rejects a malformed target with the parse-error path", async () => {
		const r = await runProtocol({ name: "hidl", mode: "declaration", target: "pkg@1.0" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toMatch(/^hidl: Cannot parse/);
	});
});

describe("runProtocol hidl implementations", () => {
	it("explains the missing C++ LSP and emits a version-aware compdb recipe when no clangd is active", async () => {
		// No clangd is started in the unit-test environment — this is the
		// expected fall-through, and we verify the message is actionable.
		// Without a build/[make/]core/version_defaults.mk in `cwd`, the
		// recipe falls through to the "unknown version" branch which lists
		// both the modern and legacy compdb recipes.
		const r = await runProtocol({ name: "hidl", mode: "implementations", target: "IComposer" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("No C++ language server is active");
		expect(r.output).toContain("BnHwComposer");
		expect(r.output).toContain("BpHwComposer");
		// Version-aware recipe (unknown branch) — must include the modern
		// SOONG_GEN_COMPDB recipe and the pre-Android-10 ninja fallback.
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
		expect(r.output).toContain("ninja -f out/combined-");
		expect(r.output).toContain("could not be detected");
		// Generic prose from the old fall-through must be gone.
		expect(r.output).not.toContain("Build the tree once");
	});

	it("emits the Android 10+ recipe when build/make/core/version_defaults.mk reports API 29+", async () => {
		const dir = path.join(cwd, "build", "make", "core");
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, "version_defaults.mk"), "PLATFORM_SDK_VERSION := 34\n", "utf8");
		const r = await runProtocol({ name: "hidl", mode: "implementations", target: "IComposer" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("SOONG_GEN_COMPDB=1");
		// Android 14 recipe should NOT include the legacy ninja fallback.
		expect(r.output).not.toContain("prebuilts/build-tools/linux-x86/bin/ninja");
		expect(r.output).not.toContain("could not be detected");
	});

	it("emits the pre-Android-10 ninja recipe when version_defaults.mk reports API < 29", async () => {
		const dir = path.join(cwd, "build", "core");
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, "version_defaults.mk"), "PLATFORM_SDK_VERSION := 28\n", "utf8");
		const r = await runProtocol({ name: "hidl", mode: "implementations", target: "IComposer" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toContain("prebuilts/build-tools/linux-x86/bin/ninja");
		expect(r.output).toContain("-t compdb g.cc.cc g.cc.ccNoDeps");
		expect(r.output).not.toContain("SOONG_GEN_COMPDB=1");
	});

	it("rejects malformed targets before consulting the LSP", async () => {
		const r = await runProtocol({ name: "hidl", mode: "implementations", target: "pkg@1.0" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toMatch(/^hidl: Cannot parse/);
	});
});

describe("runProtocol input validation (hidl-specific)", () => {
	it("rejects unknown hidl modes with a useful list", async () => {
		const r = await runProtocol({ name: "hidl", mode: "make-coffee", target: "IComposer" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("unknown mode 'make-coffee'");
		expect(r.output).toContain("declaration");
		expect(r.output).toContain("implementations");
	});

	it("lists hidl as a known protocol", async () => {
		const r = await runProtocol({ name: "wat", mode: "declaration", target: "x" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("hidl");
	});
});
