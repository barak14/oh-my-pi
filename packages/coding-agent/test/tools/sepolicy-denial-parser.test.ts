import { describe, expect, it } from "bun:test";
import { parseDenialLog } from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/denial-parser";

describe("parseDenialLog", () => {
	it("parses an audit.log shape denial", () => {
		const text =
			'type=AVC msg=audit(1700000000.123:42): avc:  denied  { read } for  pid=1234 comm="surfaceflinger" path="/dev/msr0" dev="tmpfs" ino=987 scontext=u:r:surfaceflinger:s0 tcontext=u:object_r:vendor_block_device:s0 tclass=chr_file permissive=0';
		const r = parseDenialLog(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.denials).toHaveLength(1);
		const d = r.denials[0]!;
		expect(d.scontext).toBe("u:r:surfaceflinger:s0");
		expect(d.tcontext).toBe("u:object_r:vendor_block_device:s0");
		expect(d.tclass).toBe("chr_file");
		expect(d.permissions).toEqual(["read"]);
		expect(d.path).toBe("/dev/msr0");
		expect(d.comm).toBe("surfaceflinger");
		expect(d.pid).toBe(1234);
		expect(d.dev).toBe("tmpfs");
		expect(d.ino).toBe(987);
		expect(d.permissive).toBe(false);
		expect(d.line).toBe(1);
	});

	it("parses a dmesg shape denial", () => {
		const text =
			'[ 1234.567890] type=1400 audit(1700000000.456:99): avc: denied { write open } for pid=4567 comm="cameraserver" path="/dev/video0" dev="tmpfs" ino=42 scontext=u:r:cameraserver:s0 tcontext=u:object_r:video_device:s0 tclass=chr_file permissive=0';
		const r = parseDenialLog(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.denials).toHaveLength(1);
		const d = r.denials[0]!;
		expect(d.permissions).toEqual(["write", "open"]);
		expect(d.scontext).toBe("u:r:cameraserver:s0");
		expect(d.tclass).toBe("chr_file");
		expect(d.path).toBe("/dev/video0");
		expect(d.comm).toBe("cameraserver");
	});

	it("parses a logcat shape denial", () => {
		const text =
			'01-01 00:00:00.000  1234  1234 W audit  : type=1400 audit(0.0:1): avc: denied { read } for pid=1234 comm="myservice" scontext=u:r:myservice:s0 tcontext=u:object_r:my_data_file:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.denials).toHaveLength(1);
		const d = r.denials[0]!;
		expect(d.scontext).toBe("u:r:myservice:s0");
		expect(d.tcontext).toBe("u:object_r:my_data_file:s0");
		expect(d.tclass).toBe("file");
		expect(d.permissions).toEqual(["read"]);
		expect(d.comm).toBe("myservice");
		expect(d.pid).toBe(1234);
		expect(d.line).toBe(1);
	});

	it("parses multiple denials in a single mixed-format input", () => {
		const text = [
			'[ 0.001] type=1400 audit(0.0:1): avc: denied { read } for pid=1 comm="init" scontext=u:r:init:s0 tcontext=u:object_r:proc:s0 tclass=file permissive=0',
			'01-01 00:00:00.000  2  2 W audit  : type=1400 audit(0.0:2): avc: denied { write } for pid=2 comm="zygote" scontext=u:r:zygote:s0 tcontext=u:object_r:cgroup:s0 tclass=file permissive=0',
			'type=AVC msg=audit(0.0:3): avc: denied { add } for pid=3 comm="servicemanager" scontext=u:r:servicemanager:s0 tcontext=u:object_r:default_android_service:s0 tclass=service_manager permissive=0',
		].join("\n");
		const r = parseDenialLog(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.denials).toHaveLength(3);
		expect(r.denials.map(d => d.tclass)).toEqual(["file", "file", "service_manager"]);
		expect(r.denials.map(d => d.line)).toEqual([1, 2, 3]);
	});

	it("reports 1-based line numbers inside a multi-line input", () => {
		const text = [
			"# preamble",
			"irrelevant noise line",
			'type=AVC msg=audit(0.0:1): avc: denied { read } for pid=1 comm="x" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0',
		].join("\n");
		const r = parseDenialLog(text);
		expect(r.denials).toHaveLength(1);
		expect(r.denials[0]!.line).toBe(3);
	});

	it("skips non-AVC lines silently (no diagnostic)", () => {
		const text = [
			"01-01 00:00:00.000  1  1 I tag: hello world",
			"[ 0.001] usb 1-1: new high-speed USB device",
			"type=USER_AUTH msg=audit(0.0:1): pid=1 uid=0 success=1",
			"",
		].join("\n");
		const r = parseDenialLog(text);
		expect(r.denials).toEqual([]);
		expect(r.diagnostics).toEqual([]);
	});

	it("captures `name=` as path when `path=` is absent", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { create } for pid=1 comm="x" name="newfile" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.denials[0]!.path).toBe("newfile");
	});

	it("prefers `path=` over `name=` when both are present", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { create } for pid=1 comm="x" name="newfile" path="/data/full/path" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.denials[0]!.path).toBe("/data/full/path");
	});

	it("handles quoted comm values with spaces", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { read } for pid=1 comm="my service" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.denials[0]!.comm).toBe("my service");
	});

	it("records permissive=true when permissive=1 is set", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { read } for pid=1 comm="x" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=1';
		const r = parseDenialLog(text);
		expect(r.denials[0]!.permissive).toBe(true);
	});

	it("treats `avc: granted` as permissive when the permissive field is absent", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: granted { read } for pid=1 comm="x" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file';
		const r = parseDenialLog(text);
		expect(r.denials[0]!.permissive).toBe(true);
	});

	it("emits a diagnostic and defaults to permissive=false on a non-0/1 permissive value", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { read } for pid=1 comm="x" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=2';
		const r = parseDenialLog(text);
		expect(r.denials).toHaveLength(1);
		expect(r.denials[0]!.permissive).toBe(false);
		expect(r.diagnostics.some(d => /unexpected permissive/.test(d.message))).toBe(true);
	});

	it("expands a multi-permission block", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { read write open ioctl } for pid=1 comm="x" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.denials[0]!.permissions).toEqual(["read", "write", "open", "ioctl"]);
	});

	it("omits optional fields when the audit record does not include them", () => {
		const text =
			"type=AVC msg=audit(0.0:1): avc: denied { read } for pid=1 scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0";
		const r = parseDenialLog(text);
		const d = r.denials[0]!;
		expect(d.path).toBeUndefined();
		expect(d.comm).toBeUndefined();
		expect(d.dev).toBeUndefined();
		expect(d.ino).toBeUndefined();
		expect(d.pid).toBe(1);
	});

	it("emits a diagnostic for an avc line missing the permission block", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied for pid=1 comm="x" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.denials).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/permission block/);
	});

	it("emits a diagnostic for an avc line missing required scontext", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { read } for pid=1 comm="x" tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.denials).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/scontext/);
	});

	it("returns no denials for empty input", () => {
		expect(parseDenialLog("").denials).toEqual([]);
		expect(parseDenialLog("\n\n\n").denials).toEqual([]);
	});

	it("handles dmesg lines with whitespace inside the timestamp brackets", () => {
		const text =
			'[   12.000001] type=1400 audit(0.0:1): avc: denied { read } for pid=1 comm="x" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		expect(r.denials).toHaveLength(1);
		expect(r.denials[0]!.scontext).toBe("u:r:x:s0");
	});

	it("preserves field values that contain `=` inside quoted strings", () => {
		const text =
			'type=AVC msg=audit(0.0:1): avc: denied { read } for pid=1 comm="weird=name" path="/foo=bar" scontext=u:r:x:s0 tcontext=u:object_r:y:s0 tclass=file permissive=0';
		const r = parseDenialLog(text);
		const d = r.denials[0]!;
		expect(d.comm).toBe("weird=name");
		expect(d.path).toBe("/foo=bar");
	});
});
