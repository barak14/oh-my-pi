import { describe, expect, it } from "bun:test";
import { findMacros } from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/macro-finder";

describe("findMacros", () => {
	it("locates a canonical binder_call definition and extracts its permission shape", () => {
		const text = [
			"#####################################",
			"# binder_call(clientdomain, serverdomain)",
			"# Allow clientdomain to perform binder IPC to serverdomain.",
			"define(`binder_call', `",
			"# Call the server domain and optionally transfer references to it.",
			"allow $1 $2:binder { call transfer };",
			"# Allow the serverdomain to transfer references to the client on the reply.",
			"allow $2 $1:binder transfer;",
			"# Receive and use open files from the server.",
			"allow $1 $2:fd use;",
			"')",
			"",
		].join("\n");
		const r = findMacros(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.macros).toHaveLength(1);
		const m = r.macros[0]!;
		expect(m.name).toBe("binder_call");
		expect(m.line).toBe(4);
		expect(m.body).toContain("allow $1 $2:binder { call transfer };");
		expect(m.body).toContain("allow $1 $2:fd use;");
		// The binder body's brace group `{ call transfer }` is preceded by
		// `:binder` — a literal tclass — so it surfaces as a permissionShape.
		// `:fd use` (no braces) is correctly ignored.
		expect(m.permissionShape).toEqual([{ tclass: "binder", permissions: ["call", "transfer"] }]);
	});

	it("rejects brace bodies containing `$` (M4 args) per the v1 plan-locked decision", () => {
		// `:tclass { $1 read }` LOOKS like a permission shape but the `$1`
		// makes it ambiguous (could be templated). v1 rejects rather than
		// guess.
		const text = "define(`templated', `allow x y:file { $1 read };')";
		const r = findMacros(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.macros[0]!.permissionShape).toEqual([]);
	});

	it("rejects brace bodies containing `-` (set subtraction) per the v1 plan-locked decision", () => {
		// `:tclass { write -read }` looks like set subtraction, not a
		// vanilla perm list. v1 rejects to avoid surfacing wrong macros.
		const text = "define(`subtraction', `allow x y:file { write -read };')";
		const r = findMacros(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.macros[0]!.permissionShape).toEqual([]);
	});

	it("does not surface attribute-set braces or templated-arg braces as permission shapes", () => {
		const text = [
			"define(`mixed', `",
			"typeattribute $1 { appdomain -system_app };",
			"neverallow { $1 -shell } domain:process fork;",
			"allow $1 self:fd { use getattr };",
			"')",
		].join("\n");
		const r = findMacros(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.macros[0]!.permissionShape).toEqual([{ tclass: "fd", permissions: ["use", "getattr"] }]);
	});

	it("captures permission lists that wrap across multiple lines in the body", () => {
		const text = ["define(`wrapped', `", "allow $1 $2:file {", "  read", "  open", "  getattr", "};", "')"].join(
			"\n",
		);
		const r = findMacros(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.macros[0]!.permissionShape).toEqual([{ tclass: "file", permissions: ["read", "open", "getattr"] }]);
	});

	it("does not pick up `define(` inside the body of another macro", () => {
		const text = [
			"define(`outer', `",
			"  define(`inner', `body_inner')",
			"  allow $1 self:fd { use };",
			"')",
			"",
			"define(`after_outer', `tail')",
		].join("\n");
		const r = findMacros(text);
		expect(r.diagnostics).toEqual([]);
		expect(r.macros.map(m => m.name)).toEqual(["outer", "after_outer"]);
		const outer = r.macros[0]!;
		expect(outer.body).toContain("define(`inner', `body_inner')");
		expect(outer.permissionShape).toEqual([{ tclass: "fd", permissions: ["use"] }]);
	});

	it("strips `#`-style line comments before locating openers", () => {
		const text = [
			"# define(`commented', `body') -- this is documentation, not a real define",
			"define(`real', `body')",
		].join("\n");
		const r = findMacros(text);
		expect(r.macros.map(m => m.name)).toEqual(["real"]);
	});

	it("handles an unquoted body (the `define(name, ifelse(...))` shape)", () => {
		const text = "define(`recovery_only', ifelse(target_recovery, `true', $1, ))";
		const r = findMacros(text);
		expect(r.diagnostics).toEqual([]);
		const m = r.macros[0]!;
		expect(m.name).toBe("recovery_only");
		expect(m.body).toBe("ifelse(target_recovery, `true', $1, )");
		expect(m.permissionShape).toEqual([]);
	});

	it("emits a diagnostic for a define() with an unbalanced body quote", () => {
		const text = ["define(`broken', `", "allow $1 self:fd use;"].join("\n");
		const r = findMacros(text);
		expect(r.macros).toEqual([]);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.severity).toBe("error");
		expect(r.diagnostics[0]!.message).toMatch(/unbalanced M4 quote/);
	});

	it("finds multiple definitions in one file in source order", () => {
		const text = ["define(`a', `body_a')", "define(`b', `body_b')", "define(`c', `body_c')"].join("\n");
		const r = findMacros(text);
		expect(r.macros.map(m => m.name)).toEqual(["a", "b", "c"]);
		expect(r.macros.map(m => m.line)).toEqual([1, 2, 3]);
		expect(r.macros.map(m => m.body)).toEqual(["body_a", "body_b", "body_c"]);
	});

	it("returns empty results for a file with no defines", () => {
		expect(findMacros("").macros).toEqual([]);
		expect(findMacros("# just a comment\n\n# another\n").macros).toEqual([]);
		expect(findMacros("allow x y:z perm;\n").macros).toEqual([]);
	});
});
