import { describe, expect, it } from "bun:test";
import { parseInitRc } from "@oh-my-pi/pi-coding-agent/lsp/protocol/services/init-rc-parser";

const F = "init.rc";

describe("parseInitRc", () => {
	it("parses a single-service block (the surfaceflinger.rc shape)", () => {
		const text = [
			"service surfaceflinger /system/bin/surfaceflinger",
			"    class core animation",
			"    user system",
			"    group graphics drmrpc readproc",
			"    onrestart restart zygote",
			"    writepid /dev/stune/foreground/tasks",
			"",
		].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services).toHaveLength(1);
		const sf = r.services[0]!;
		expect(sf.name).toBe("surfaceflinger");
		expect(sf.binary).toBe("/system/bin/surfaceflinger");
		expect(sf.args).toEqual([]);
		expect(sf.line).toBe(1);
		expect(sf.classes).toEqual(["core", "animation"]);
		expect(sf.user).toBe("system");
		expect(sf.groups).toEqual(["graphics", "drmrpc", "readproc"]);
		expect(sf.rawOptions.get("onrestart")).toEqual(["restart zygote"]);
		expect(sf.rawOptions.get("writepid")).toEqual(["/dev/stune/foreground/tasks"]);
	});

	it("parses multiple service blocks in one file", () => {
		const text = [
			"service ueventd /sbin/ueventd",
			"    class core",
			"    seclabel u:r:ueventd:s0",
			"",
			"service console /system/bin/sh",
			"    class core",
			"    console",
			"    user shell",
			"",
		].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services.map(s => s.name)).toEqual(["ueventd", "console"]);
		expect(r.services[1]!.user).toBe("shell");
		expect(r.services[1]!.rawOptions.has("console")).toBe(true);
	});

	it("captures arguments after the binary", () => {
		const text = "service flash_recovery /system/bin/install-recovery.sh --flag\n    class main\n    oneshot\n";
		const r = parseInitRc(text, F);
		expect(r.services[0]!.binary).toBe("/system/bin/install-recovery.sh");
		expect(r.services[0]!.args).toEqual(["--flag"]);
		expect(r.services[0]!.rawOptions.has("oneshot")).toBe(true);
	});

	it("captures capabilities tokens", () => {
		const text = ["service alpha /system/bin/alpha", "    capabilities NET_ADMIN NET_RAW SYS_NICE", ""].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services[0]!.capabilities).toEqual(["NET_ADMIN", "NET_RAW", "SYS_NICE"]);
	});

	it("captures socket / disabled / priority as raw options", () => {
		const text = [
			"service alpha /system/bin/alpha",
			"    socket alpha stream 0660 root system",
			"    disabled",
			"    priority -20",
			"",
		].join("\n");
		const r = parseInitRc(text, F);
		const def = r.services[0]!;
		expect(def.rawOptions.get("socket")).toEqual(["alpha stream 0660 root system"]);
		expect(def.rawOptions.has("disabled")).toBe(true);
		expect(def.rawOptions.get("priority")).toEqual(["-20"]);
	});

	it("terminates a service block at the next top-level directive (no blank line needed)", () => {
		const text = [
			"service alpha /system/bin/alpha",
			"    class core",
			"service beta /system/bin/beta",
			"    class main",
		].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services).toHaveLength(2);
		expect(r.services[0]!.name).toBe("alpha");
		expect(r.services[1]!.name).toBe("beta");
		expect(r.services[1]!.classes).toEqual(["main"]);
	});

	it("skips top-level `on` and `import` directives", () => {
		const text = [
			"import /init.usb.rc",
			"on early-init",
			"    write /proc/sys/kernel/sysrq 0",
			"service alpha /system/bin/alpha",
			"    class main",
		].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services).toHaveLength(1);
		expect(r.services[0]!.name).toBe("alpha");
	});

	it("strips `#`-style comments", () => {
		const text = [
			"# this is the first service",
			"service alpha /system/bin/alpha # trailing comment",
			"    class main # another",
			"",
		].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services).toHaveLength(1);
		expect(r.services[0]!.binary).toBe("/system/bin/alpha");
		expect(r.services[0]!.classes).toEqual(["main"]);
	});

	it("joins backslash-continued lines into one logical token sequence", () => {
		const text = ["service alpha \\", "    /system/bin/alpha arg1", "    class main", ""].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services).toHaveLength(1);
		expect(r.services[0]!.binary).toBe("/system/bin/alpha");
		expect(r.services[0]!.args).toEqual(["arg1"]);
	});

	it("emits a diagnostic for a `service` line missing name or binary", () => {
		const text = "service\n    class main\n";
		const r = parseInitRc(text, F);
		expect(r.services).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/missing name or command/);
		expect(r.diagnostics[0]!.file).toBe(F);
		expect(r.diagnostics[0]!.line).toBe(1);
	});

	it("returns no services for an empty or comment-only file", () => {
		expect(parseInitRc("", F).services).toEqual([]);
		expect(parseInitRc("\n\n# comment only\n\n", F).services).toEqual([]);
	});

	it("reports the 1-based line number of the `service` opener", () => {
		const text = ["# preamble", "", "service alpha /system/bin/alpha", "    class main"].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services[0]!.line).toBe(3);
	});

	it("handles tabs and mixed whitespace in option indentation", () => {
		const text = ["service alpha /system/bin/alpha", "\tclass core", "  \tuser system", ""].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services[0]!.classes).toEqual(["core"]);
		expect(r.services[0]!.user).toBe("system");
	});

	it("recovers from a malformed indented option with no service in scope", () => {
		const text = ["    class orphan", "service alpha /system/bin/alpha", "    user root", ""].join("\n");
		const r = parseInitRc(text, F);
		expect(r.services).toHaveLength(1);
		expect(r.services[0]!.user).toBe("root");
	});
});
