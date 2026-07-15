import { describe, expect, it } from "bun:test";
import { findRegistrationSites } from "@oh-my-pi/pi-coding-agent/lsp/protocol/services/registration-finder";

const F = "main.cpp";

describe("findRegistrationSites", () => {
	it("finds an addService call with a string-literal name", () => {
		const text = `
      sp<IServiceManager> sm = defaultServiceManager();
      sm->addService(String16("media.player"), service);
    `;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]).toMatchObject({
			kind: "addService.literal",
			name: "media.player",
			expression: '"media.player"',
		});
	});

	it("captures Class::getServiceName() as `addService.method` with the raw expression", () => {
		const text = `
      sm->addService(String16(SurfaceFlinger::getServiceName()), flinger,
                     false, IServiceManager::DUMP_FLAG_PRIORITY_CRITICAL);
    `;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]).toMatchObject({
			kind: "addService.method",
			name: null,
			expression: "SurfaceFlinger::getServiceName()",
		});
	});

	it("captures Class::SERVICE_NAME as `addService.constant` with the raw expression", () => {
		const text = `sm->addService(String16(GpuService::SERVICE_NAME), gpuservice, false);`;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]).toMatchObject({
			kind: "addService.constant",
			name: null,
			expression: "GpuService::SERVICE_NAME",
		});
	});

	it("finds BinderService<X>::publish() with the template parameter", () => {
		const text = `BinderService<CameraService>::publish();`;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]).toMatchObject({
			kind: "BinderService.publish",
			name: null,
			expression: "CameraService",
		});
	});

	it("also matches BinderService<X>::publishAndJoinThreadPool()", () => {
		const text = `BinderService<MyService>::publishAndJoinThreadPool();`;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]!.kind).toBe("BinderService.publish");
		expect(r.sites[0]!.expression).toBe("MyService");
	});

	it('finds HIDL-style registerAsService("instance")', () => {
		const text = `
      auto status = composer->registerAsService("default");
    `;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]).toMatchObject({
			kind: "registerAsService",
			name: "default",
		});
	});

	it("strips // line comments before matching (no false positives from commented-out code)", () => {
		const text = `// sm->addService(String16("ghost"), service);
sm->addService(String16("real"), service);`;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]!.name).toBe("real");
	});

	it("strips block comments", () => {
		const text = `/* sm->addService(String16("ghost"), service); */
sm->addService(String16("real"), service);`;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]!.name).toBe("real");
	});

	it("survives a String16 expression containing nested parentheses", () => {
		const text = `sm->addService(String16(name_for(getFoo(arg))), service);`;
		const r = findRegistrationSites(text, F);
		expect(r.sites).toHaveLength(1);
		expect(r.sites[0]!.expression).toBe("name_for(getFoo(arg))");
	});

	it("returns no sites for a file with no registration calls", () => {
		const text = `
      #include <some/header.h>
      void noop() { /* nothing here */ }
    `;
		expect(findRegistrationSites(text, F).sites).toEqual([]);
	});

	it("captures multiple addService calls in line order with stable ordering", () => {
		const text = [
			"void main_surfaceflinger() {",
			"  sm->addService(String16(SurfaceFlinger::getServiceName()), flinger, false);",
			"  sm->addService(String16(GpuService::SERVICE_NAME), gpuservice, false);",
			"  BinderService<DisplayService>::publish();",
			"}",
		].join("\n");
		const r = findRegistrationSites(text, F);
		expect(r.sites.map(s => s.line)).toEqual([2, 3, 4]);
	});
});
