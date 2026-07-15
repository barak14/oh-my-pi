import { describe, expect, it } from "bun:test";
import {
	type AllowRule,
	type AttributeDecl,
	type DontauditRule,
	type MacroCall,
	type NeverallowRule,
	parseTe,
	type TypeAttributeAssoc,
	type TypeDecl,
	type TypeTransition,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/te-parser";

describe("parseTe — type declarations", () => {
	it("parses a bare `type` declaration", () => {
		const r = parseTe("type msr_device;");
		expect(r.diagnostics).toEqual([]);
		expect(r.rules).toHaveLength(1);
		const t = r.rules[0] as TypeDecl;
		expect(t.kind).toBe("type");
		expect(t.name).toBe("msr_device");
		expect(t.attributes).toEqual([]);
		expect(t.line).toBe(1);
	});

	it("parses a `type` with attributes (the AOSP `vendor_data_file, file_type, …` shape)", () => {
		const r = parseTe("type vendor_data_file, file_type, data_file_type, core_data_file_type;");
		expect(r.diagnostics).toEqual([]);
		const t = r.rules[0] as TypeDecl;
		expect(t.name).toBe("vendor_data_file");
		expect(t.attributes).toEqual(["file_type", "data_file_type", "core_data_file_type"]);
	});

	it("parses a `type` declaration that spans multiple lines", () => {
		const r = parseTe("type  msr_device,\n    file_type,\n    dev_type;");
		const t = r.rules[0] as TypeDecl;
		expect(t.name).toBe("msr_device");
		expect(t.attributes).toEqual(["file_type", "dev_type"]);
		expect(t.line).toBe(1);
	});

	it("flags a `type` with no name", () => {
		const r = parseTe("type;");
		expect(r.rules).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.message).toMatch(/missing name/);
	});

	it("flags a malformed attribute list (trailing comma)", () => {
		const r = parseTe("type foo, bar,;");
		const t = r.rules[0] as TypeDecl | undefined;
		expect(t?.attributes).toEqual(["bar"]);
		expect(r.diagnostics.some(d => /trailing ','/.test(d.message))).toBe(true);
	});
});

describe("parseTe — attribute declarations", () => {
	it("parses an `attribute` declaration", () => {
		const r = parseTe("attribute domain_deprecated;");
		expect(r.diagnostics).toEqual([]);
		const a = r.rules[0] as AttributeDecl;
		expect(a.kind).toBe("attribute");
		expect(a.name).toBe("domain_deprecated");
	});

	it("flags extra tokens after an attribute name", () => {
		const r = parseTe("attribute foo bar;");
		expect(r.rules).toHaveLength(1);
		expect(r.diagnostics.some(d => /unexpected tokens/.test(d.message))).toBe(true);
	});
});

describe("parseTe — typeattribute", () => {
	it("parses a single attribute association", () => {
		const r = parseTe("typeattribute msr_device dev_type;");
		expect(r.diagnostics).toEqual([]);
		const a = r.rules[0] as TypeAttributeAssoc;
		expect(a.kind).toBe("typeattribute");
		expect(a.type).toBe("msr_device");
		expect(a.attributes).toEqual(["dev_type"]);
	});

	it("parses multiple attributes whitespace-separated", () => {
		const r = parseTe("typeattribute foo dev_type file_type mlstrustedobject;");
		const a = r.rules[0] as TypeAttributeAssoc;
		expect(a.attributes).toEqual(["dev_type", "file_type", "mlstrustedobject"]);
	});

	it("flags missing attribute", () => {
		const r = parseTe("typeattribute msr_device;");
		expect(r.rules).toEqual([]);
		expect(r.diagnostics.some(d => /at least one attribute/.test(d.message))).toBe(true);
	});
});

describe("parseTe — allow / neverallow / dontaudit", () => {
	it("parses single-permission allow rule (no braces)", () => {
		const r = parseTe("allow init_t msr_device:chr_file read;");
		expect(r.diagnostics).toEqual([]);
		const a = r.rules[0] as AllowRule;
		expect(a.kind).toBe("allow");
		expect(a.scontext).toBe("init_t");
		expect(a.tcontext).toBe("msr_device");
		expect(a.tclass).toBe("chr_file");
		expect(a.permissions).toEqual({ kind: "list", permissions: ["read"] });
	});

	it("parses multi-permission allow rule with brace list", () => {
		const r = parseTe("allow init_t msr_device:chr_file { read write };");
		const a = r.rules[0] as AllowRule;
		expect(a.permissions).toEqual({
			kind: "list",
			permissions: ["read", "write"],
		});
	});

	it("parses an allow rule with a brace-list class (the `{ file dir }` shape)", () => {
		const r = parseTe("allow shell vendor_data_file:{ file dir } { read getattr };");
		const a = r.rules[0] as AllowRule;
		expect(a.tclass).toEqual(["file", "dir"]);
		expect(a.permissions).toEqual({
			kind: "list",
			permissions: ["read", "getattr"],
		});
	});

	it("parses an allow rule with `*` (all permissions)", () => {
		const r = parseTe("allow init_t self:capability *;");
		const a = r.rules[0] as AllowRule;
		expect(a.permissions).toEqual({ kind: "all" });
	});

	it("parses an allow rule with `~perm` (complement, single)", () => {
		const r = parseTe("allow init_t self:capability ~sys_admin;");
		const a = r.rules[0] as AllowRule;
		expect(a.permissions).toEqual({
			kind: "complement",
			permissions: ["sys_admin"],
		});
	});

	it("parses an allow rule with `~{ a b }` (complement, list)", () => {
		const r = parseTe("allow init_t self:capability ~{ sys_admin sys_module };");
		const a = r.rules[0] as AllowRule;
		expect(a.permissions).toEqual({
			kind: "complement",
			permissions: ["sys_admin", "sys_module"],
		});
	});

	it("parses neverallow with the same shape", () => {
		const r = parseTe("neverallow { domain -init } self:capability sys_admin;");
		expect(r.rules).toHaveLength(1);
		const n = r.rules[0] as NeverallowRule;
		expect(n.kind).toBe("neverallow");
		expect(n.scontext).toMatch(/^\{/);
		expect(n.permissions).toEqual({
			kind: "list",
			permissions: ["sys_admin"],
		});
	});

	it("parses dontaudit with the same shape", () => {
		const r = parseTe("dontaudit init_t msr_device:chr_file { open };");
		const d = r.rules[0] as DontauditRule;
		expect(d.kind).toBe("dontaudit");
		expect(d.permissions).toEqual({ kind: "list", permissions: ["open"] });
	});

	it("handles `t:class` with no whitespace around the colon", () => {
		const r = parseTe("allow init_t msr_device:chr_file read;");
		expect(r.diagnostics).toEqual([]);
		const a = r.rules[0] as AllowRule;
		expect(a.tcontext).toBe("msr_device");
		expect(a.tclass).toBe("chr_file");
	});

	it("handles `t :class` with whitespace before the colon", () => {
		const r = parseTe("allow init_t msr_device :chr_file read;");
		const a = r.rules[0] as AllowRule;
		expect(a.tcontext).toBe("msr_device");
		expect(a.tclass).toBe("chr_file");
	});

	it("handles a multi-line allow rule", () => {
		const r = parseTe(["allow init_t msr_device:chr_file", "    { read write open };"].join("\n"));
		const a = r.rules[0] as AllowRule;
		expect(a.permissions).toEqual({
			kind: "list",
			permissions: ["read", "write", "open"],
		});
		expect(a.line).toBe(1);
	});

	it("flags a malformed allow rule (no class)", () => {
		const r = parseTe("allow init_t msr_device read;");
		expect(r.diagnostics.some(d => /malformed allow/.test(d.message))).toBe(true);
	});

	it("flags trailing tokens after the perm set but still emits the rule", () => {
		const r = parseTe("allow init_t msr_device:chr_file read garbage extra;");
		const a = r.rules[0] as AllowRule;
		expect(a.kind).toBe("allow");
		expect(a.permissions).toEqual({ kind: "list", permissions: ["read"] });
		expect(r.diagnostics.some(d => /trailing tokens/.test(d.message))).toBe(true);
	});
});

describe("parseTe — type_transition", () => {
	it("parses a basic type_transition", () => {
		const r = parseTe("type_transition init_t shell_exec:process shell;");
		expect(r.diagnostics).toEqual([]);
		const t = r.rules[0] as TypeTransition;
		expect(t.kind).toBe("type_transition");
		expect(t.scontext).toBe("init_t");
		expect(t.tcontext).toBe("shell_exec");
		expect(t.tclass).toBe("process");
		expect(t.newType).toBe("shell");
		expect(t.filename).toBeUndefined();
	});

	it('parses a filename type_transition (the `"name"` form)', () => {
		const r = parseTe('type_transition init_t system_data_file:file system_app_data_file "config.xml";');
		const t = r.rules[0] as TypeTransition;
		expect(t.newType).toBe("system_app_data_file");
		expect(t.filename).toBe("config.xml");
	});

	it("parses a type_transition with a brace-list class", () => {
		const r = parseTe("type_transition init_t var_log_file:{ file dir } system_log_file;");
		const t = r.rules[0] as TypeTransition;
		expect(t.tclass).toEqual(["file", "dir"]);
		expect(t.newType).toBe("system_log_file");
	});

	it("flags a malformed type_transition (missing class)", () => {
		const r = parseTe("type_transition init_t shell_exec process shell;");
		expect(r.diagnostics.some(d => /type_transition/.test(d.message))).toBe(true);
	});
});

describe("parseTe — macro calls", () => {
	it("parses a binder_call macro call (opaque, name + args)", () => {
		const r = parseTe("binder_call(foo, bar);");
		expect(r.diagnostics).toEqual([]);
		const m = r.rules[0] as MacroCall;
		expect(m.kind).toBe("macro_call");
		expect(m.name).toBe("binder_call");
		expect(m.args).toEqual(["foo", "bar"]);
	});

	it("parses a single-arg macro", () => {
		const r = parseTe("init_daemon_domain(my_daemon);");
		const m = r.rules[0] as MacroCall;
		expect(m.name).toBe("init_daemon_domain");
		expect(m.args).toEqual(["my_daemon"]);
	});

	it("parses a no-arg macro", () => {
		const r = parseTe("full_treble_only();");
		const m = r.rules[0] as MacroCall;
		expect(m.name).toBe("full_treble_only");
		expect(m.args).toEqual([]);
	});

	it("parses a macro that spans multiple lines", () => {
		const r = parseTe("add_service(\n    cameraserver,\n    camera_service\n);");
		const m = r.rules[0] as MacroCall;
		expect(m.name).toBe("add_service");
		expect(m.args).toEqual(["cameraserver", "camera_service"]);
		expect(m.line).toBe(1);
	});
});

describe("parseTe — comment handling", () => {
	it("strips `#` line comments", () => {
		const r = parseTe(["# leading comment", "type msr_device; # trailing"].join("\n"));
		expect(r.diagnostics).toEqual([]);
		expect(r.rules).toHaveLength(1);
		expect((r.rules[0] as TypeDecl).line).toBe(2);
	});

	it("strips `/* */` block comments and preserves line numbering", () => {
		const text = ["/* a", " multi-line", " comment */", "type msr_device;"].join("\n");
		const r = parseTe(text);
		expect(r.rules).toHaveLength(1);
		expect((r.rules[0] as TypeDecl).line).toBe(4);
	});

	it("strips an inline block comment without disturbing surrounding tokens", () => {
		const r = parseTe("allow init_t /* old: shell_t */ msr_device:chr_file read;");
		expect(r.diagnostics).toEqual([]);
		const a = r.rules[0] as AllowRule;
		expect(a.scontext).toBe("init_t");
		expect(a.tcontext).toBe("msr_device");
	});

	it("does not treat `#` inside a quoted filename as a comment", () => {
		const r = parseTe('type_transition init_t data_file:file foo "log#1.txt";');
		const t = r.rules[0] as TypeTransition;
		expect(t.filename).toBe("log#1.txt");
	});

	it("handles an unterminated block comment by dropping the rest of input", () => {
		const r = parseTe("type foo;\n/* never closed\ntype bar;");
		expect(r.rules).toHaveLength(1);
		expect((r.rules[0] as TypeDecl).name).toBe("foo");
	});
});

describe("parseTe — diagnostics & edge cases", () => {
	it("returns empty rules and diagnostics for empty input", () => {
		expect(parseTe("").rules).toEqual([]);
		expect(parseTe("").diagnostics).toEqual([]);
	});

	it("returns empty rules for a comment-only file", () => {
		const r = parseTe("# just a comment\n/* and another */\n\n");
		expect(r.rules).toEqual([]);
		expect(r.diagnostics).toEqual([]);
	});

	it("reports an unterminated final statement as a diagnostic, not a rule", () => {
		const r = parseTe("type foo");
		expect(r.rules).toEqual([]);
		expect(r.diagnostics.some(d => /unterminated/.test(d.message))).toBe(true);
	});

	it("keeps parsing after a malformed statement", () => {
		const r = parseTe("allow nonsense;\ntype msr_device;");
		expect(r.rules.some(rl => rl.kind === "type")).toBe(true);
	});

	it("reports 1-based line numbers across multiple statements", () => {
		const text = ["type a;", "type b;", "", "type c;"].join("\n");
		const r = parseTe(text);
		expect(r.rules.map(rl => rl.line)).toEqual([1, 2, 4]);
	});

	it("parses a small mixed-statement file end-to-end", () => {
		const text = [
			"# msr device labelling",
			"type msr_device, dev_type;",
			"attribute msr_capable;",
			"typeattribute msr_device msr_capable;",
			"",
			"# allow rules",
			"allow init_t msr_device:chr_file { read write };",
			"neverallow untrusted_app msr_device:chr_file *;",
			"dontaudit kernel msr_device:chr_file getattr;",
			"",
			"# transition + macro",
			"type_transition init_t msr_device_exec:process msr_device;",
			"init_daemon_domain(msr_device);",
		].join("\n");
		const r = parseTe(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.rules.map(rl => rl.kind)).toEqual([
			"type",
			"attribute",
			"typeattribute",
			"allow",
			"neverallow",
			"dontaudit",
			"type_transition",
			"macro_call",
		]);
	});
});
