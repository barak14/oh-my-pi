/**
 * Contract tests for the agent-facing diagnostic text renderer. The
 * renderer must produce a non-empty string whenever the writethrough
 * surfaced anything the agent should react to (own diagnostics, importer
 * diagnostics, or a non-empty summary), and must stay silent when the LSP
 * check did not run.
 */

import { describe, expect, it } from "bun:test";
import type { FileDiagnosticsResult } from "@oh-my-pi/pi-coding-agent/lsp";
import { formatDiagnosticsForAgent } from "@oh-my-pi/pi-coding-agent/lsp";

describe("formatDiagnosticsForAgent", () => {
	it("returns empty string when diagnostics are undefined (no LSP check ran)", () => {
		expect(formatDiagnosticsForAgent(undefined)).toBe("");
	});

	it("emits a clean confirmation including the suppression summary", () => {
		const diag: FileDiagnosticsResult = {
			messages: [],
			summary: "OK (3 pre-existing suppressed)",
			errored: false,
			suppressedCount: 3,
		};

		const out = formatDiagnosticsForAgent(diag);
		expect(out).toContain("Diagnostics: OK (3 pre-existing suppressed)");
	});

	it("returns empty when clean and summary is empty (nothing to confirm)", () => {
		const diag: FileDiagnosticsResult = { messages: [], summary: "", errored: false };
		expect(formatDiagnosticsForAgent(diag)).toBe("");
	});

	it("surfaces own messages with the summary header", () => {
		const diag: FileDiagnosticsResult = {
			messages: [
				"src/foo.ts:10:5 [error] [typescript] Cannot find name 'x'. (2304)",
				"src/foo.ts:12:1 [warning] [typescript] Unused variable 'y'.",
			],
			summary: "1 error(s), 1 warning(s)",
			errored: true,
		};

		const out = formatDiagnosticsForAgent(diag);
		expect(out).toContain("Diagnostics: 1 error(s), 1 warning(s)");
		expect(out).toContain("src/foo.ts:10:5 [error] [typescript] Cannot find name 'x'. (2304)");
		expect(out).toContain("src/foo.ts:12:1 [warning] [typescript] Unused variable 'y'.");
	});

	it("surfaces importer diagnostics in a dedicated section", () => {
		const diag: FileDiagnosticsResult = {
			messages: [],
			summary: "OK",
			errored: false,
			importers: [
				{
					file: "packages/app/src/consumer.ts",
					messages: [
						"packages/app/src/consumer.ts:42:1 [error] Type 'string' is not assignable to type 'number'. (2322)",
					],
					errored: true,
				},
			],
		};

		const out = formatDiagnosticsForAgent(diag);
		expect(out).toContain("Importer diagnostics:");
		expect(out).toContain("packages/app/src/consumer.ts (error):");
		expect(out).toContain("Type 'string' is not assignable to type 'number'. (2322)");
	});

	it("filters out importer entries with no messages", () => {
		const diag: FileDiagnosticsResult = {
			messages: [],
			summary: "OK",
			errored: false,
			importers: [
				{ file: "clean.ts", messages: [], errored: false },
				{ file: "broken.ts", messages: ["broken.ts:1:1 [error] Boom"], errored: true },
			],
		};

		const out = formatDiagnosticsForAgent(diag);
		expect(out).toContain("broken.ts (error):");
		expect(out).not.toContain("clean.ts");
	});

	it("emits both own and importer sections when both are present", () => {
		const diag: FileDiagnosticsResult = {
			messages: ["src/lib.ts:5:1 [error] Local error"],
			summary: "1 error(s)",
			errored: true,
			importers: [
				{ file: "src/consumer.ts", messages: ["src/consumer.ts:7:1 [error] Downstream error"], errored: true },
			],
		};

		const out = formatDiagnosticsForAgent(diag);
		expect(out).toContain("Diagnostics: 1 error(s)");
		expect(out).toContain("Local error");
		expect(out).toContain("Importer diagnostics:");
		expect(out).toContain("Downstream error");
		// Own section comes before importer section
		expect(out.indexOf("Local error")).toBeLessThan(out.indexOf("Importer diagnostics:"));
	});
});

describe("formatDiagnosticsForAgent — forward-ref demotion", () => {
	it("renders regressions verbatim and demotes forward-refs into one block (own + importers)", () => {
		const out = formatDiagnosticsForAgent({
			server: "typescript",
			messages: [
				"src/a.ts:5:1 [error] Type 'string' is not assignable to type 'number'. (2322)",
				"src/a.ts:9:1 [error] Cannot find name 'Enemy'. (2304)",
			],
			summary: "2 error(s)",
			errored: true,
			importers: [
				{
					file: "src/b.ts",
					messages: ["src/b.ts:3:1 [error] Expected 1 arguments, but got 2. (2554)"],
					errored: true,
				},
			],
		});
		// regression stays inline under the header
		expect(out).toContain("  src/a.ts:5:1 [error] Type 'string'");
		// summary keeps full counts
		expect(out).toContain("Diagnostics: 2 error(s)");
		// forward-refs (own + importer) folded into one trailing block
		expect(out).toContain("2 unresolved/arity diagnostics — expected if mid-feature, must be zero when done:");
		expect(out).toContain("  src/a.ts:9:1 [error] Cannot find name 'Enemy'. (2304)");
		expect(out).toContain("  src/b.ts:3:1 [error] Expected 1 arguments, but got 2. (2554)");
		// the importer's only message demoted, so the importer header is dropped
		// and the message appears solely inside the forward-ref block
		expect(out).not.toContain("Importer diagnostics:");
		expect(out.indexOf("(2554)")).toBe(out.lastIndexOf("(2554)"));
	});

	it("drops the importer header when all importer messages demote", () => {
		const out = formatDiagnosticsForAgent({
			server: "typescript",
			messages: [],
			summary: "1 error(s)",
			errored: true,
			importers: [
				{ file: "src/b.ts", messages: ["src/b.ts:3:1 [error] Cannot find name 'X'. (2304)"], errored: true },
			],
		});
		expect(out).not.toContain("Importer diagnostics:");
		expect(out).toContain("1 unresolved/arity diagnostics");
	});
});
