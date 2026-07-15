import { describe, expect, it } from "bun:test";
import { parseVintfManifest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/services/vintf-parser";

const F = "manifest.xml";

describe("parseVintfManifest", () => {
	it("parses a framework-shape HIDL manifest with versioned interfaces", () => {
		const text = `<manifest version="1.0" type="framework">
    <hal>
        <name>android.hidl.manager</name>
        <transport>hwbinder</transport>
        <version>1.1</version>
        <interface>
            <name>IServiceManager</name>
            <instance>default</instance>
        </interface>
    </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.manifestType).toBe("framework");
		expect(r.hals).toHaveLength(1);
		const h = r.hals[0]!;
		expect(h.name).toBe("android.hidl.manager");
		expect(h.transport).toBe("hwbinder");
		expect(h.version).toBe("1.1");
		expect(h.format).toBe("hidl");
		expect(h.interfaces).toEqual([{ name: "IServiceManager", instances: ["default"] }]);
	});

	it("captures multiple HALs in declaration order", () => {
		const text = `<manifest type="device">
  <hal><name>android.hardware.foo</name><transport>hwbinder</transport><version>1.0</version></hal>
  <hal><name>android.hardware.bar</name><transport>hwbinder</transport><version>2.0</version></hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.hals.map(h => h.name)).toEqual(["android.hardware.foo", "android.hardware.bar"]);
	});

	it('records `format="aidl"` distinct from default `hidl`', () => {
		const text = `<manifest type="device">
  <hal format="aidl">
    <name>android.hardware.power</name>
    <interface><name>IPower</name><instance>default</instance></interface>
  </hal>
  <hal format="hidl">
    <name>android.hardware.power.legacy</name>
    <transport>hwbinder</transport>
    <version>1.0</version>
  </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.hals[0]!.format).toBe("aidl");
		expect(r.hals[0]!.transport).toBeUndefined();
		expect(r.hals[1]!.format).toBe("hidl");
		expect(r.hals[1]!.transport).toBe("hwbinder");
	});

	it('records `format="native"` and accepts the absent transport', () => {
		const text = `<manifest type="framework">
  <hal format="native">
    <name>netutils-wrapper</name>
    <version>1.0</version>
  </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		const h = r.hals[0]!;
		expect(h.format).toBe("native");
		expect(h.transport).toBeUndefined();
		expect(h.version).toBe("1.0");
	});

	it("captures multiple instances on a single interface", () => {
		const text = `<manifest type="device">
  <hal>
    <name>android.hardware.audio</name>
    <transport>hwbinder</transport>
    <version>2.0</version>
    <interface>
      <name>IDevicesFactory</name>
      <instance>default</instance>
      <instance>backup</instance>
    </interface>
  </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.hals[0]!.interfaces[0]!.instances).toEqual(["default", "backup"]);
	});

	it("captures multiple <interface> blocks per <hal>", () => {
		const text = `<manifest type="device">
  <hal>
    <name>android.hardware.foo</name>
    <transport>hwbinder</transport>
    <version>1.0</version>
    <interface><name>IAlpha</name><instance>default</instance></interface>
    <interface><name>IBeta</name><instance>backup</instance></interface>
  </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.hals[0]!.interfaces.map(i => i.name)).toEqual(["IAlpha", "IBeta"]);
	});

	it('preserves transport attribute variants (e.g. arch="32+64")', () => {
		const text = `<manifest type="framework">
  <hal>
    <name>android.hidl.memory</name>
    <transport arch="32+64">passthrough</transport>
    <version>1.0</version>
  </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.hals[0]!.transport).toBe("passthrough");
	});

	it("reports the 1-based line of each <hal> opener", () => {
		const text = [
			'<manifest type="framework">',
			"  <hal>",
			"    <name>android.x.first</name>",
			"    <transport>hwbinder</transport>",
			"    <version>1.0</version>",
			"  </hal>",
			"  <hal>",
			"    <name>android.x.second</name>",
			"    <transport>hwbinder</transport>",
			"    <version>1.0</version>",
			"  </hal>",
			"</manifest>",
		].join("\n");
		const r = parseVintfManifest(text, F);
		expect(r.hals[0]!.line).toBe(2);
		expect(r.hals[1]!.line).toBe(7);
	});

	it("emits a diagnostic and skips a <hal> that has no <name>", () => {
		const text = `<manifest type="device">
  <hal>
    <transport>hwbinder</transport>
  </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.hals).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/no <name>/);
		expect(r.diagnostics[0]!.file).toBe(F);
	});

	it("returns an empty result for a manifest with no <hal> blocks", () => {
		const text = `<manifest type="framework"><sepolicy><version>33.0</version></sepolicy></manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.hals).toEqual([]);
		expect(r.manifestType).toBe("framework");
	});

	it("reports an unterminated <hal> with a diagnostic and recovers at the next opener", () => {
		const text = `<manifest type="device">
  <hal>
    <name>android.hardware.broken</name>
    <transport>hwbinder</transport>
  <hal>
    <name>android.hardware.recovered</name>
    <transport>hwbinder</transport>
    <version>1.0</version>
  </hal>
</manifest>`;
		const r = parseVintfManifest(text, F);
		expect(r.diagnostics.some(d => /no <\/hal>/.test(d.message))).toBe(true);
		expect(r.hals.map(h => h.name)).toContain("android.hardware.recovered");
	});
});
