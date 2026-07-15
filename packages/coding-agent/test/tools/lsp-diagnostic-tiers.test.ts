/**
 * Contract tests for the forward-ref diagnostic tier classifier. The
 * classifier partitions pre-formatted diagnostic messages by their trailing
 * `(code)` into a forward-ref tier (unresolved symbols / arity — the
 * expected residue of mid-feature work) and a regression tier (everything
 * else, rendered verbatim). Unknown codes MUST land in the regression tier
 * so table drift degrades to verbosity, never to hiding.
 */

import { describe, expect, it } from "bun:test";
import {
	extractDiagnosticCode,
	FORWARD_REF_BLOCK_CAP,
	partitionMessages,
	renderForwardRefBlock,
	tierMessagesForFeedback,
} from "@oh-my-pi/pi-coding-agent/lsp/diagnostic-tiers";

const TS_UNRESOLVED = "src/spawner.ts:42:10 [error] [typescript] Cannot find name 'Enemy'. (2304)";
const TS_ARITY = "src/spawner.ts:44:3 [error] [typescript] Expected 1 arguments, but got 2. (2554)";
const CS_UNRESOLVED =
	"Assets/Spawner.cs:12:9 [error] [csharp] The name 'Enemy' does not exist in the current context (CS0103)";
const CS_CTOR_ARITY =
	"Assets/Spawner.cs:14:9 [error] [csharp] 'Enemy' does not contain a constructor that takes 2 arguments (CS1729)";
const TYPE_MISMATCH =
	"src/spawner.ts:50:5 [error] [typescript] Type 'string' is not assignable to type 'number'. (2322)";
const NO_CODE = "src/spawner.ts:1:1 [warning] something linty";

describe("extractDiagnosticCode", () => {
	it("extracts trailing parenthesized codes", () => {
		expect(extractDiagnosticCode(TS_UNRESOLVED)).toBe("2304");
		expect(extractDiagnosticCode(CS_UNRESOLVED)).toBe("CS0103");
	});
	it("returns null when no trailing code", () => {
		expect(extractDiagnosticCode(NO_CODE)).toBeNull();
	});
	it("does not match parenthesized text mid-message", () => {
		expect(extractDiagnosticCode("a.ts:1:1 [error] call is bad (foo)")).toBe("foo"); // trailing → matches
		expect(extractDiagnosticCode("a.ts:1:1 [error] call (foo) is bad")).toBeNull(); // mid-message → no match
	});
});

describe("partitionMessages", () => {
	it("routes unresolved-symbol and arity codes to forwardRefs, rest to regressions", () => {
		const { regressions, forwardRefs } = partitionMessages([
			TS_UNRESOLVED,
			TS_ARITY,
			CS_UNRESOLVED,
			CS_CTOR_ARITY,
			TYPE_MISMATCH,
			NO_CODE,
		]);
		expect(forwardRefs).toEqual([TS_UNRESOLVED, TS_ARITY, CS_UNRESOLVED, CS_CTOR_ARITY]);
		expect(regressions).toEqual([TYPE_MISMATCH, NO_CODE]);
	});
	it("unknown codes default to regression tier", () => {
		const { regressions, forwardRefs } = partitionMessages(["a.ts:1:1 [error] mystery (XY9999)"]);
		expect(forwardRefs).toEqual([]);
		expect(regressions).toHaveLength(1);
	});
});

describe("renderForwardRefBlock", () => {
	it("returns empty for empty input", () => {
		expect(renderForwardRefBlock([])).toEqual([]);
	});
	it("renders header + indented lines, capped with (+N more)", () => {
		const msgs = Array.from(
			{ length: FORWARD_REF_BLOCK_CAP + 3 },
			(_, i) => `a.ts:${i + 1}:1 [error] Cannot find name 'X${i}'. (2304)`,
		);
		const block = renderForwardRefBlock(msgs);
		expect(block[0]).toBe(
			`${msgs.length} unresolved/arity diagnostics — expected if mid-feature, must be zero when done:`,
		);
		expect(block).toHaveLength(1 + FORWARD_REF_BLOCK_CAP + 1);
		expect(block.at(-1)).toBe("  (+3 more)");
		expect(block[1]).toBe(`  ${msgs[0]}`);
	});
});

describe("tierMessagesForFeedback", () => {
	it("is identity when nothing demotes", () => {
		expect(tierMessagesForFeedback([TYPE_MISMATCH, NO_CODE])).toEqual([TYPE_MISMATCH, NO_CODE]);
	});
	it("appends the block after regressions", () => {
		const out = tierMessagesForFeedback([TS_UNRESOLVED, TYPE_MISMATCH]);
		expect(out[0]).toBe(TYPE_MISMATCH);
		expect(out[1]).toMatch(/^1 unresolved\/arity diagnostics/);
		expect(out[2]).toBe(`  ${TS_UNRESOLVED}`);
	});
});
