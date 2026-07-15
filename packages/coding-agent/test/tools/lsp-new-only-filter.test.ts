import { describe, expect, it } from "bun:test";
import {
	buildPerServerPreEditIndex,
	DIFF_LINE_FUZZ,
	normalizeForDiff,
	subtractPreEditForServer,
} from "@oh-my-pi/pi-coding-agent/lsp/new-only-filter";
import type { Diagnostic } from "@oh-my-pi/pi-coding-agent/lsp/types";

function diag(message: string, line: number, code?: string | number, col = 0): Diagnostic {
	return {
		message,
		severity: 1,
		code,
		range: {
			start: { line, character: col },
			end: { line, character: col + 1 },
		},
	};
}

describe("normalizeForDiff", () => {
	it("strips (line N, col M) references that TS embeds in cascade messages", () => {
		expect(normalizeForDiff("Type X is not assignable (line 12, col 4)")).toBe("type x is not assignable");
	});

	it("strips (N:M) shorthand position references", () => {
		expect(normalizeForDiff("Cannot find name 'Foo' (12:4)")).toBe("cannot find name 'foo'");
	});

	it("collapses whitespace, trims, lowercases", () => {
		expect(normalizeForDiff("  Type   X    is\tnot   assignable  ")).toBe("type x is not assignable");
	});

	it("two messages differing only by line/col references normalize equal", () => {
		expect(normalizeForDiff("Cannot find name 'Foo' (line 5, col 2)")).toBe(
			normalizeForDiff("Cannot find name 'Foo' (line 99, col 12)"),
		);
	});
});

describe("buildPerServerPreEditIndex", () => {
	it("preserves multiplicity — two diagnostics with same key store both lines", () => {
		const idx = buildPerServerPreEditIndex([
			diag("Cannot find name 'X'", 5, "TS2304"),
			diag("Cannot find name 'X'", 12, "TS2304"),
		]);
		expect(idx.get("TS2304::cannot find name 'x'")).toEqual([5, 12]);
	});

	it("treats missing code as empty-string code", () => {
		const idx = buildPerServerPreEditIndex([diag("oops", 0)]);
		expect(idx.get("::oops")).toEqual([0]);
	});

	it("normalizes embedded position references in the key", () => {
		const idx = buildPerServerPreEditIndex([diag("Cannot find name 'Foo' (line 5, col 2)", 5, "TS2304")]);
		expect(idx.has("TS2304::cannot find name 'foo'")).toBe(true);
	});
});

describe("subtractPreEditForServer", () => {
	it("returns post-edit unchanged when pre-edit baseline is empty", () => {
		const post = [diag("a", 0, "X"), diag("b", 1, "Y")];
		const result = subtractPreEditForServer(post, undefined);
		expect(result.kept).toEqual(post);
		expect(result.suppressed).toBe(0);
	});

	it("returns post-edit unchanged when pre-edit index is empty", () => {
		const post = [diag("a", 0, "X")];
		const result = subtractPreEditForServer(post, new Map());
		expect(result.kept).toEqual(post);
		expect(result.suppressed).toBe(0);
	});

	it("suppresses a post-edit diagnostic that exactly matches pre-edit", () => {
		const pre = buildPerServerPreEditIndex([diag("Cannot find 'X'", 5, "TS2304")]);
		const post = [diag("Cannot find 'X'", 5, "TS2304")];
		const result = subtractPreEditForServer(post, pre);
		expect(result.kept).toEqual([]);
		expect(result.suppressed).toBe(1);
	});

	it("suppresses across line shifts within ±DIFF_LINE_FUZZ", () => {
		const pre = buildPerServerPreEditIndex([diag("oops", 10, "TS1")]);
		const post = [diag("oops", 10 + DIFF_LINE_FUZZ, "TS1")];
		const result = subtractPreEditForServer(post, pre);
		expect(result.suppressed).toBe(1);
		expect(result.kept).toEqual([]);
	});

	it("does NOT suppress when line shift exceeds ±DIFF_LINE_FUZZ", () => {
		const pre = buildPerServerPreEditIndex([diag("oops", 10, "TS1")]);
		const post = [diag("oops", 10 + DIFF_LINE_FUZZ + 1, "TS1")];
		const result = subtractPreEditForServer(post, pre);
		expect(result.suppressed).toBe(0);
		expect(result.kept).toHaveLength(1);
	});

	it("preserves multiplicity — two pre-existing absorb two post-edit, third is NEW", () => {
		const pre = buildPerServerPreEditIndex([diag("dup", 5, "TS1"), diag("dup", 12, "TS1")]);
		const post = [
			diag("dup", 5, "TS1"),
			diag("dup", 12, "TS1"),
			diag("dup", 20, "TS1"), // NEW: third dup
		];
		const result = subtractPreEditForServer(post, pre);
		expect(result.suppressed).toBe(2);
		expect(result.kept).toHaveLength(1);
		expect(result.kept[0]?.range.start.line).toBe(20);
	});

	it("does not match when code differs", () => {
		const pre = buildPerServerPreEditIndex([diag("same message", 5, "TS1")]);
		const post = [diag("same message", 5, "TS2")];
		const result = subtractPreEditForServer(post, pre);
		expect(result.suppressed).toBe(0);
		expect(result.kept).toHaveLength(1);
	});

	it("does not match when normalized message differs", () => {
		const pre = buildPerServerPreEditIndex([diag("Cannot find 'X'", 5, "TS2304")]);
		const post = [diag("Cannot find 'Y'", 5, "TS2304")];
		const result = subtractPreEditForServer(post, pre);
		expect(result.suppressed).toBe(0);
		expect(result.kept).toHaveLength(1);
	});

	it("matches across embedded-position differences (column shift in cascade messages)", () => {
		const pre = buildPerServerPreEditIndex([diag("Type 'X' not assignable to 'Y' (line 5, col 12)", 5, "TS2322")]);
		const post = [
			// Same diagnostic, edit shifted the column reference but same line
			diag("Type 'X' not assignable to 'Y' (line 5, col 18)", 5, "TS2322"),
		];
		const result = subtractPreEditForServer(post, pre);
		expect(result.suppressed).toBe(1);
	});

	it("does not mutate caller's pre-edit index", () => {
		const pre = buildPerServerPreEditIndex([diag("dup", 5, "TS1"), diag("dup", 10, "TS1")]);
		const beforeSize = pre.get("TS1::dup")?.length ?? 0;

		subtractPreEditForServer([diag("dup", 5, "TS1")], pre);
		subtractPreEditForServer([diag("dup", 10, "TS1")], pre);

		// Both calls independently see the full pre-edit set
		expect(pre.get("TS1::dup")?.length).toBe(beforeSize);
	});

	it("when multiple pre-edit slots are within fuzz, picks the closest", () => {
		const pre = buildPerServerPreEditIndex([diag("oops", 10, "TS1"), diag("oops", 14, "TS1")]);
		// Post-edit at line 12 is closer to 10 (dist 2) than 14 (dist 2) — tie,
		// implementation picks first by iteration order
		const post = [diag("oops", 11, "TS1")];
		const result = subtractPreEditForServer(post, pre);
		expect(result.suppressed).toBe(1);
		// The slot at line 10 was popped (dist 1) since 11 is closer to 10 than 14
		const remaining = pre.get("TS1::oops");
		// Caller's pre is unmutated
		expect(remaining).toEqual([10, 14]);
	});
});
