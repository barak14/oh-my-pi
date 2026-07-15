import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveService } from "@oh-my-pi/pi-coding-agent/lsp/protocol/services/resolver";

let cwd: string;

async function write(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
}

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-services-resolver-"));
});

afterEach(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

describe("resolveService", () => {
	it("joins rc + bp + cpp registration site for a literal-named service via bp-module hop", async () => {
		await write(
			"frameworks/av/media/mediaserver/mediaserver.rc",
			"service media /system/bin/mediaserver\n    class main\n",
		);
		await write(
			"frameworks/av/media/mediaserver/Android.bp",
			'cc_binary { name: "mediaserver", srcs: ["main_mediaserver.cpp"] }',
		);
		await write(
			"frameworks/av/media/mediaserver/main_mediaserver.cpp",
			`int main() {
        sm->addService(String16("media"), service);
      }`,
		);

		const info = await resolveService("media", { cwd });
		expect(info.definitions).toHaveLength(1);
		expect(info.definitions[0]!.binary).toBe("/system/bin/mediaserver");
		expect(info.registrations).toHaveLength(1);
		expect(info.registrations[0]).toMatchObject({
			kind: "addService.literal",
			name: "media",
			via: "bp-module",
			file: "frameworks/av/media/mediaserver/main_mediaserver.cpp",
		});
		expect(info.registrations[0]!.bpModule?.name).toBe("mediaserver");
	});

	it("matches a SurfaceFlinger-style indirect getServiceName() expression", async () => {
		await write(
			"frameworks/native/services/surfaceflinger/surfaceflinger.rc",
			"service surfaceflinger /system/bin/surfaceflinger\n    class core animation\n",
		);
		await write("frameworks/native/services/surfaceflinger/Android.bp", 'cc_binary { name: "surfaceflinger" }');
		await write(
			"frameworks/native/services/surfaceflinger/main_surfaceflinger.cpp",
			`int main() {
        sm->addService(String16(SurfaceFlinger::getServiceName()), flinger, false);
      }`,
		);

		const info = await resolveService("surfaceflinger", { cwd });
		expect(info.registrations).toHaveLength(1);
		expect(info.registrations[0]!.kind).toBe("addService.method");
		expect(info.registrations[0]!.expression).toBe("SurfaceFlinger::getServiceName()");
	});

	it("matches BinderService<X>::publish() even when class name differs from service name", async () => {
		await write(
			"frameworks/av/cameraserver/cameraserver.rc",
			"service cameraserver /system/bin/cameraserver\n    class main\n",
		);
		await write("frameworks/av/cameraserver/Android.bp", 'cc_binary { name: "cameraserver" }');
		await write(
			"frameworks/av/cameraserver/main_cameraserver.cpp",
			`int main() { BinderService<CameraService>::publish(); }`,
		);

		const info = await resolveService("cameraserver", { cwd });
		expect(info.registrations).toHaveLength(1);
		expect(info.registrations[0]!.kind).toBe("BinderService.publish");
		expect(info.registrations[0]!.expression).toBe("CameraService");
	});

	it("drops literal-named addService sites that don't match the query", async () => {
		await write("a.rc", "service alpha /system/bin/alpha\n    class main\n");
		await write("Android.bp", 'cc_binary { name: "alpha" }');
		await write(
			"main_alpha.cpp",
			`int main() {
        sm->addService(String16("alpha"), a);
        sm->addService(String16("beta"), b);
      }`,
		);
		const info = await resolveService("alpha", { cwd });
		expect(info.registrations).toHaveLength(1);
		expect(info.registrations[0]!.name).toBe("alpha");
	});

	it("reports a note when no rc service is found", async () => {
		const info = await resolveService("nonexistent", { cwd });
		expect(info.definitions).toEqual([]);
		expect(info.notes.some(n => /no init\.rc service/.test(n))).toBe(true);
	});

	it("reports a note when no bp module owns the binary path", async () => {
		await write("a.rc", "service alpha /system/bin/alpha\n    class main\n");
		const info = await resolveService("alpha", { cwd });
		expect(info.notes.some(n => /no Android\.bp module owns/.test(n))).toBe(true);
		expect(info.registrations).toEqual([]);
	});

	it("surfaces HALs whose FQN's last segment matches the query (loose match)", async () => {
		await write(
			"system/manifest.xml",
			`<manifest type="device">
        <hal><name>android.hardware.camera.provider</name><transport>hwbinder</transport><version>2.4</version></hal>
        <hal><name>android.hardware.audio</name><transport>hwbinder</transport><version>5.0</version></hal>
      </manifest>`,
		);
		const info = await resolveService("camera", { cwd });
		expect(info.hals.map(h => h.name)).toEqual(["android.hardware.camera.provider"]);
	});

	it("honours a manual scanDirs hint (no bp module index used)", async () => {
		await write("somewhere/main.cpp", `int main() { sm->addService(String16("manual"), s); }`);
		const info = await resolveService("manual", { cwd, scanDirs: ["somewhere"] });
		expect(info.registrations).toHaveLength(1);
		expect(info.registrations[0]!.via).toBe("manual");
	});

	it("respects fileBudget cap and surfaces a note when exhausted", async () => {
		await write("a.rc", "service alpha /system/bin/alpha\n    class main\n");
		await write("Android.bp", 'cc_binary { name: "alpha" }');
		// Three .cpp files in scope; budget=1 should stop after first.
		for (let i = 0; i < 3; i++) {
			await write(`f${i}.cpp`, `int main() { sm->addService(String16("alpha"), s); }`);
		}
		const info = await resolveService("alpha", { cwd, fileBudget: 1 });
		expect(info.notes.some(n => /registration-site scan stopped at fileBudget=1/.test(n))).toBe(true);
		// Exactly one site should have been collected since exactly one file scanned.
		expect(info.registrations).toHaveLength(1);
	});
});
