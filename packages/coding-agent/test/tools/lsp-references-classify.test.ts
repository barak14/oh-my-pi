import { describe, expect, it } from "bun:test";
import { classifyLine, classifyReferences } from "@oh-my-pi/pi-coding-agent/lsp/references-classify";
import type { Location } from "@oh-my-pi/pi-coding-agent/lsp/types";

describe("classifyLine", () => {
	it("tags `name(` as call", () => {
		expect(classifyLine("  applyEdit(input);", "applyEdit")).toBe("call");
		expect(classifyLine("foo.bar();", "bar")).toBe("call");
	});

	it("tags `name = …` as write", () => {
		expect(classifyLine("counter = 0;", "counter")).toBe("write");
		expect(classifyLine("count += 1;", "count")).toBe("write");
		expect(classifyLine("idx++;", "idx")).toBe("write");
	});

	it("classifies C# event subscription operators only for event symbols", () => {
		expect(classifyLine("publisher.Changed += OnChanged;", "Changed", 24)).toBe("subscribe");
		expect(classifyLine("publisher.Changed -= OnChanged;", "Changed", 24)).toBe("unsubscribe");
	});

	it("classifies handler registration for method and function symbols", () => {
		expect(classifyLine("publisher.Changed += OnChanged;", "OnChanged", 6)).toBe("subscribe");
		expect(classifyLine("publisher.Changed -= onChanged;", "onChanged", 12)).toBe("unsubscribe");
	});

	it("keeps compound assignment as write for non-event or absent symbol kinds", () => {
		expect(classifyLine("health += damage;", "health", 8)).toBe("write");
		expect(classifyLine("health += damage;", "health")).toBe("write");
	});

	it("does NOT tag `: name = …` (default type-arg) as write", () => {
		expect(classifyLine("function f<T : Base = Default>(): void {}", "Base")).toBe("read");
	});

	it("tags type annotations and reads as read", () => {
		expect(classifyLine("const x: BankInfo = y;", "BankInfo")).toBe("read");
		expect(classifyLine("return foo.bar;", "bar")).toBe("read");
		expect(classifyLine("function f(arg: Foo) {}", "Foo")).toBe("read");
	});

	it("respects identifier boundaries", () => {
		// `count` should not match `counter`.
		expect(classifyLine("counter = 1;", "count")).toBe("read");
	});

	it("handles regex-special characters in names", () => {
		expect(classifyLine("$foo();", "$foo")).toBe("call");
	});

	it("returns read on empty line", () => {
		expect(classifyLine("", "anything")).toBe("read");
	});
});

describe("classifyReferences", () => {
	it("tags definition matches as def", async () => {
		const tmp = `${process.env.TMPDIR ?? "/tmp"}/omp-lsp-classify-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`;
		await Bun.write(tmp, ["export function foo() { return 1; }", "foo();", "foo();"].join("\n"));

		const uri = `file://${tmp}`;
		const refs: Location[] = [
			{ uri, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } } }, // def
			{ uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } } }, // call
		];
		const defs: Location[] = [refs[0]!];
		const out = await classifyReferences(refs, "foo", defs);
		expect(out).toHaveLength(2);
		expect(out[0]!.kind).toBe("def");
		expect(out[1]!.kind).toBe("call");
	});

	it("passes symbol kind through to per-line classification", async () => {
		const tmp = `${process.env.TMPDIR ?? "/tmp"}/omp-lsp-classify-event-${Date.now()}-${Math.random().toString(36).slice(2)}.cs`;
		await Bun.write(tmp, ["Changed += OnChanged;", "Changed -= OnChanged;"].join("\n"));

		const uri = `file://${tmp}`;
		const refs: Location[] = [
			{ uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } } },
			{ uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 7 } } },
		];
		const out = await classifyReferences(refs, "Changed", [], 24);
		expect(out.map(item => item.kind)).toEqual(["subscribe", "unsubscribe"]);
	});

	it("falls back to read on missing files", async () => {
		const refs: Location[] = [
			{
				uri: "file:///does/not/exist.ts",
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
			},
		];
		const out = await classifyReferences(refs, "foo");
		expect(out[0]!.kind).toBe("read");
	});
});
