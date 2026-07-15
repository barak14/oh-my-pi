import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildServiceIndex } from "@oh-my-pi/pi-coding-agent/lsp/protocol/services/indexer";

let cwd: string;

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-services-indexer-"));
});

afterEach(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

describe("buildServiceIndex", () => {
	it("parses init.rc + per-component .rc files into a name-keyed map", async () => {
		await write("system/core/rootdir/init.rc", "service ueventd /sbin/ueventd\n    class core\n");
		await write(
			"frameworks/native/services/surfaceflinger/surfaceflinger.rc",
			"service surfaceflinger /system/bin/surfaceflinger\n    class core animation\n    user system\n",
		);

		const index = await buildServiceIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.services.has("ueventd")).toBe(true);
		expect(index.services.has("surfaceflinger")).toBe(true);
		const sf = index.services.get("surfaceflinger")![0]!;
		expect(sf.binary).toBe("/system/bin/surfaceflinger");
		expect(sf.classes).toEqual(["core", "animation"]);
		expect(sf.file).toBe("frameworks/native/services/surfaceflinger/surfaceflinger.rc");
		expect(index.stats.rcFiles).toBe(2);
		expect(index.stats.services).toBe(2);
	});

	it("parses vintf manifest.xml and keys HALs by FQN", async () => {
		await write(
			"system/libhidl/vintfdata/manifest.xml",
			`<manifest version="1.0" type="framework">
  <hal>
    <name>android.hidl.manager</name>
    <transport>hwbinder</transport>
    <version>1.1</version>
    <interface><name>IServiceManager</name><instance>default</instance></interface>
  </hal>
</manifest>`,
		);

		const index = await buildServiceIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.hals.has("android.hidl.manager")).toBe(true);
		const hal = index.hals.get("android.hidl.manager")![0]!;
		expect(hal.transport).toBe("hwbinder");
		expect(hal.format).toBe("hidl");
		expect(hal.manifestType).toBe("framework");
		expect(hal.file).toBe("system/libhidl/vintfdata/manifest.xml");
	});

	it("skips Repo and prebuilts manifest.xml files (not vintf)", async () => {
		await write(
			".repo/manifest.xml",
			`<?xml version="1.0"?><manifest><project name="not-a-vintf-thing"/></manifest>`,
		);
		await write(
			"prebuilts/clang-tools/manifest.xml",
			`<?xml version="1.0"?><manifest><hal><name>fake</name></hal></manifest>`,
		);
		await write(
			"system/manifest.xml",
			`<manifest type="device"><hal><name>android.hardware.real</name><transport>hwbinder</transport><version>1.0</version></hal></manifest>`,
		);

		const index = await buildServiceIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.manifestFiles).toEqual(["system/manifest.xml"]);
		expect(index.hals.has("android.hardware.real")).toBe(true);
		expect(index.hals.has("fake")).toBe(false);
	});

	it("skips compatibility_matrices/ subtrees (schemas, not declarations)", async () => {
		await write(
			"hardware/interfaces/compatibility_matrices/manifest.xml",
			`<manifest type="device"><hal><name>fake-schema</name></hal></manifest>`,
		);
		await write(
			"hardware/interfaces/manifest.xml",
			`<manifest type="device"><hal><name>android.hardware.legit</name><transport>hwbinder</transport><version>1.0</version></hal></manifest>`,
		);
		const index = await buildServiceIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.hals.has("android.hardware.legit")).toBe(true);
		expect(index.hals.has("fake-schema")).toBe(false);
	});

	it("aggregates duplicate service names across multiple .rc files", async () => {
		await write("rc1.rc", "service x /system/bin/x\n    class core\n");
		await write("rc2.rc", "service x /system/bin/x\n    class main\n");
		const index = await buildServiceIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.services.get("x")).toHaveLength(2);
	});

	it("returns empty maps when no rc / manifest files are present", async () => {
		await write("readme.md", "# nothing service-y here");
		const index = await buildServiceIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.services.size).toBe(0);
		expect(index.hals.size).toBe(0);
		expect(index.stats.rcFiles).toBe(0);
		expect(index.stats.manifestFiles).toBe(0);
	});

	it("records stats for files / services / hals / duration", async () => {
		await write("a.rc", "service alpha /system/bin/alpha\n    class core\n");
		// not named manifest.xml — should be ignored
		await write("m.xml", `<manifest type="device"><hal><name>x</name></hal></manifest>`);
		await write(
			"manifest.xml",
			`<manifest type="device"><hal><name>android.hardware.x</name><transport>hwbinder</transport><version>1.0</version></hal></manifest>`,
		);
		const index = await buildServiceIndex({ workspaceRoot: cwd, indexedRoots: null, skipRoots: null });
		expect(index.stats.rcFiles).toBe(1);
		expect(index.stats.manifestFiles).toBe(1);
		expect(index.stats.services).toBe(1);
		expect(index.stats.hals).toBe(1);
		expect(typeof index.stats.durationMs).toBe("number");
	});

	it("honours indexedRoots / skipRoots scope filtering", async () => {
		await write("vendor/quest/foo.rc", "service kept /system/bin/kept\n    class core\n");
		await write("ignored/bar.rc", "service dropped /system/bin/dropped\n    class core\n");
		const index = await buildServiceIndex({
			workspaceRoot: cwd,
			indexedRoots: ["vendor"],
			skipRoots: null,
		});
		expect(index.services.has("kept")).toBe(true);
		expect(index.services.has("dropped")).toBe(false);
	});
});
