import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { enrichWithContext, resolveContextLines } from "@oh-my-pi/pi-coding-agent/lsp/references-context";
import type { Location } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("resolveContextLines", () => {
	it("returns null for false / undefined", () => {
		expect(resolveContextLines(false)).toBeNull();
		expect(resolveContextLines(undefined)).toBeNull();
	});

	it("defaults to 2 for true", () => {
		expect(resolveContextLines(true)).toBe(2);
	});

	it("accepts numbers", () => {
		expect(resolveContextLines(3)).toBe(3);
	});

	it("caps at 5", () => {
		expect(resolveContextLines(99)).toBe(5);
	});

	it("rejects sub-1 numbers", () => {
		expect(resolveContextLines(0)).toBeNull();
		expect(resolveContextLines(-2)).toBeNull();
	});
});

describe("enrichWithContext", () => {
	let tmp: TempDir;

	beforeEach(() => {
		tmp = TempDir.createSync("@omp-refs-ctx-");
	});

	afterEach(async () => {
		await tmp.remove();
	});

	it("emits ±N source lines for code targets with the hit line marked", async () => {
		const filePath = path.join(tmp.path(), "foo.ts");
		await Bun.write(
			filePath,
			[
				"export function alpha() {}",
				"// hit-pre-1",
				"// hit-pre-2",
				"alpha();",
				"// hit-post-1",
				"// hit-post-2",
			].join("\n"),
		);
		const refs: Location[] = [
			{
				uri: `file://${filePath}`,
				range: { start: { line: 3, character: 0 }, end: { line: 3, character: 5 } },
			},
		];
		const out = await enrichWithContext(refs, 2);
		expect(out).toHaveLength(1);
		const enr = out[0]!;
		expect(enr.isMarkdown).toBe(false);
		// 2 before + 1 hit + 2 after = 5 ContextLine entries.
		expect(enr.context).toHaveLength(5);
		const hits = enr.context.filter(c => c.isHit);
		expect(hits).toHaveLength(1);
		expect(hits[0]!.text).toBe("alpha();");
		expect(hits[0]!.line).toBe(4);
		expect(enr.context[0]!.line).toBe(2);
		expect(enr.context[4]!.line).toBe(6);
	});

	it("flags markdown targets so renderer can emit citing prose", async () => {
		const filePath = path.join(tmp.path(), "doc.md");
		await Bun.write(
			filePath,
			["# Doc", "Here is a paragraph that mentions the [target](./other.md) doc.", "More prose follows.", ""].join(
				"\n",
			),
		);
		const refs: Location[] = [
			{
				uri: `file://${filePath}`,
				range: { start: { line: 1, character: 30 }, end: { line: 1, character: 40 } },
			},
		];
		const out = await enrichWithContext(refs, 1);
		expect(out[0]!.isMarkdown).toBe(true);
		// ±1 line on a 4-line file from line idx 1 → lines 1..3 (1-based: 1,2,3).
		expect(out[0]!.context.map(c => c.line)).toEqual([1, 2, 3]);
		expect(out[0]!.context.find(c => c.isHit)?.line).toBe(2);
	});

	it("returns empty context for missing files", async () => {
		const refs: Location[] = [
			{
				uri: "file:///does/not/exist.ts",
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
			},
		];
		const out = await enrichWithContext(refs, 2);
		expect(out[0]!.context).toEqual([]);
	});
});
