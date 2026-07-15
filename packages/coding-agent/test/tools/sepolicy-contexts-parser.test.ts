import { describe, expect, it } from "bun:test";
import {
	matchPathToContext,
	parseFileContexts,
	parseGenfsContexts,
	parsePropertyContexts,
	parseServiceContexts,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/contexts-parser";

describe("parseFileContexts", () => {
	it("parses a minimal `<path> <context>` line", () => {
		const r = parseFileContexts("/dev/null   u:object_r:null_device:s0\n");
		expect(r.diagnostics).toEqual([]);
		expect(r.entries).toHaveLength(1);
		const e = r.entries[0]!;
		expect(e.pathRegex).toBe("/dev/null");
		expect(e.fileType).toBeUndefined();
		expect(e.context).toEqual({
			user: "u",
			role: "object_r",
			type: "null_device",
			level: "s0",
		});
		expect(e.line).toBe(1);
	});

	it("parses each `-type-flag` (-f, -d, -c, -l, -p, -s, -b)", () => {
		const text = [
			"/system/bin/init           -f  u:object_r:init_exec:s0",
			"/data/local/tmp            -d  u:object_r:shell_data_file:s0",
			"/dev/tty                   -c  u:object_r:tty_device:s0",
			"/sdcard                    -l  u:object_r:rootfs:s0",
			"/dev/socket/zygote         -p  u:object_r:zygote_socket:s0",
			"/dev/socket/installd       -s  u:object_r:installd_socket:s0",
			"/dev/block/by-name/super   -b  u:object_r:super_block_device:s0",
		].join("\n");
		const r = parseFileContexts(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.entries.map(e => e.fileType)).toEqual(["file", "dir", "char", "symlink", "pipe", "sock", "block"]);
	});

	it("accepts the `--` no-flag literal between path and context", () => {
		const r = parseFileContexts("/system/bin/init   --   u:object_r:init_exec:s0\n");
		expect(r.diagnostics).toEqual([]);
		expect(r.entries).toHaveLength(1);
		expect(r.entries[0]!.fileType).toBeUndefined();
		expect(r.entries[0]!.context.type).toBe("init_exec");
	});

	it("preserves anchored regex syntax in the raw pattern", () => {
		const r = parseFileContexts("/dev/msr[0-9]+   u:object_r:msr_device:s0\n");
		expect(r.entries[0]!.pathRegex).toBe("/dev/msr[0-9]+");
	});

	it("preserves MLS categories in the level field", () => {
		const r = parseFileContexts("/data/foo  u:object_r:foo_data_file:s0:c0,c1\n");
		expect(r.entries[0]!.context.level).toBe("s0:c0,c1");
		expect(r.entries[0]!.context.type).toBe("foo_data_file");
	});

	it("strips `#` comments and skips blank lines", () => {
		const text = [
			"# header comment",
			"",
			"/dev/null   u:object_r:null_device:s0   # trailing comment",
			"",
			"# tail",
		].join("\n");
		const r = parseFileContexts(text);
		expect(r.entries).toHaveLength(1);
		expect(r.entries[0]!.pathRegex).toBe("/dev/null");
	});

	it("reports 1-based line numbers across blank/comment lines", () => {
		const text = ["# preamble", "", "/dev/null  u:object_r:null_device:s0"].join("\n");
		const r = parseFileContexts(text);
		expect(r.entries[0]!.line).toBe(3);
	});

	it("emits a diagnostic for a malformed context string", () => {
		const r = parseFileContexts("/dev/foo  not-a-context\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/malformed security context/);
	});

	it("emits a diagnostic for an unknown file-type flag", () => {
		const r = parseFileContexts("/dev/foo  -x  u:object_r:foo:s0\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/unknown file-type flag/);
	});

	it("emits a diagnostic for a line with no context", () => {
		const r = parseFileContexts("/dev/foo\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/missing context/);
	});

	it("returns no entries for an empty file", () => {
		expect(parseFileContexts("").entries).toEqual([]);
		expect(parseFileContexts("\n\n# only comments\n").entries).toEqual([]);
	});
});

describe("parseServiceContexts", () => {
	it("parses a basic service-name → context mapping", () => {
		const r = parseServiceContexts("camera   u:object_r:camera_service:s0\n");
		expect(r.diagnostics).toEqual([]);
		expect(r.entries).toHaveLength(1);
		const e = r.entries[0]!;
		expect(e.serviceName).toBe("camera");
		expect(e.context.type).toBe("camera_service");
		expect(e.line).toBe(1);
	});

	it("handles the `*` default-service wildcard", () => {
		const r = parseServiceContexts("*   u:object_r:default_android_service:s0\n");
		expect(r.entries[0]!.serviceName).toBe("*");
		expect(r.entries[0]!.context.type).toBe("default_android_service");
	});

	it("emits a diagnostic for missing context", () => {
		const r = parseServiceContexts("camera\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics[0]!.message).toMatch(/missing context/);
	});

	it("emits a diagnostic for extra trailing tokens", () => {
		const r = parseServiceContexts("camera u:object_r:camera_service:s0 extra\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics[0]!.message).toMatch(/extra tokens/);
	});
});

describe("parsePropertyContexts", () => {
	it("parses a minimal prefix → context mapping", () => {
		const r = parsePropertyContexts("persist.sys.   u:object_r:system_prop:s0\n");
		expect(r.diagnostics).toEqual([]);
		expect(r.entries).toHaveLength(1);
		const e = r.entries[0]!;
		expect(e.propertyPrefix).toBe("persist.sys.");
		expect(e.context.type).toBe("system_prop");
		expect(e.matchType).toBeUndefined();
		expect(e.matchArgs).toEqual([]);
	});

	it("captures a trailing `exact <kind>` modifier", () => {
		const r = parsePropertyContexts("ro.boot.   u:object_r:bootloader_prop:s0   exact string\n");
		const e = r.entries[0]!;
		expect(e.matchType).toBe("exact");
		expect(e.matchArgs).toEqual(["string"]);
	});

	it("captures `exact enum <values>` with multiple match args", () => {
		const r = parsePropertyContexts(
			"persist.sys.dalvik.vm.lib.   u:object_r:dalvik_prop:s0   exact enum libdvm.so libart.so\n",
		);
		const e = r.entries[0]!;
		expect(e.matchType).toBe("exact");
		expect(e.matchArgs).toEqual(["enum", "libdvm.so", "libart.so"]);
	});

	it("emits a diagnostic for missing context", () => {
		const r = parsePropertyContexts("ro.boot.\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics[0]!.message).toMatch(/missing context/);
	});
});

describe("parseGenfsContexts", () => {
	it("parses a `genfscon <fstype> <path> <context>` row", () => {
		const r = parseGenfsContexts("genfscon proc /sys/kernel/random/uuid u:object_r:proc_random:s0\n");
		expect(r.diagnostics).toEqual([]);
		expect(r.entries).toHaveLength(1);
		const e = r.entries[0]!;
		expect(e.fsType).toBe("proc");
		expect(e.pathPrefix).toBe("/sys/kernel/random/uuid");
		expect(e.context.type).toBe("proc_random");
	});

	it("emits a diagnostic if the line does not start with `genfscon`", () => {
		const r = parseGenfsContexts("proc /sys u:object_r:proc:s0\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics[0]!.message).toMatch(/must start with 'genfscon'/);
	});

	it("emits a diagnostic for missing fields", () => {
		const r = parseGenfsContexts("genfscon proc /sys\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics[0]!.message).toMatch(/missing fstype\/path\/context/);
	});

	it("emits a diagnostic for extra tokens", () => {
		const r = parseGenfsContexts("genfscon proc /sys u:object_r:proc:s0 extra\n");
		expect(r.entries).toEqual([]);
		expect(r.diagnostics[0]!.message).toMatch(/extra tokens/);
	});
});

describe("matchPathToContext", () => {
	it("returns null when no entry matches", () => {
		const { entries } = parseFileContexts("/dev/null  u:object_r:null_device:s0\n");
		expect(matchPathToContext("/data/foo", entries)).toBeNull();
	});

	it("matches an anchored literal path", () => {
		const { entries } = parseFileContexts("/dev/null  u:object_r:null_device:s0\n");
		expect(matchPathToContext("/dev/null", entries)?.context.type).toBe("null_device");
	});

	it("anchors the regex — partial matches do not count", () => {
		const { entries } = parseFileContexts("/dev/msr[0-9]+  u:object_r:msr_device:s0\n");
		expect(matchPathToContext("/dev/msr0/foo", entries)).toBeNull();
		expect(matchPathToContext("/dev/msr0", entries)?.context.type).toBe("msr_device");
		expect(matchPathToContext("/dev/msr42", entries)?.context.type).toBe("msr_device");
	});

	it("respects character-class regex syntax", () => {
		const { entries } = parseFileContexts("/dev/block/sd[a-z][0-9]?  u:object_r:disk_block_device:s0\n");
		expect(matchPathToContext("/dev/block/sda", entries)?.context.type).toBe("disk_block_device");
		expect(matchPathToContext("/dev/block/sda1", entries)?.context.type).toBe("disk_block_device");
		expect(matchPathToContext("/dev/block/sdaa", entries)).toBeNull();
	});

	it("applies last-match-wins ordering (the msr_device specificity case)", () => {
		const text = [
			"/dev(/.*)?      u:object_r:vendor_block_device:s0",
			"/dev/msr[0-9]+  u:object_r:msr_device:s0",
		].join("\n");
		const { entries } = parseFileContexts(text);
		expect(matchPathToContext("/dev/msr0", entries)?.context.type).toBe("msr_device");
		expect(matchPathToContext("/dev/foo", entries)?.context.type).toBe("vendor_block_device");
	});

	it("returns the *last* match even when an earlier entry is more specific", () => {
		const text = [
			"/dev/msr0       u:object_r:msr_device:s0",
			"/dev/msr[0-9]+  u:object_r:vendor_block_device:s0",
		].join("\n");
		const { entries } = parseFileContexts(text);
		expect(matchPathToContext("/dev/msr0", entries)?.context.type).toBe("vendor_block_device");
	});

	it("skips entries whose regex is invalid in JS rather than throwing", () => {
		const entries = [
			{
				pathRegex: "/dev/[invalid",
				fileType: undefined,
				context: { user: "u", role: "object_r", type: "broken", level: "s0" },
				line: 1,
			},
			{
				pathRegex: "/dev/null",
				fileType: undefined,
				context: {
					user: "u",
					role: "object_r",
					type: "null_device",
					level: "s0",
				},
				line: 2,
			},
		];
		expect(matchPathToContext("/dev/null", entries)?.context.type).toBe("null_device");
	});

	it("returns null on an empty entry list", () => {
		expect(matchPathToContext("/dev/null", [])).toBeNull();
	});
});
