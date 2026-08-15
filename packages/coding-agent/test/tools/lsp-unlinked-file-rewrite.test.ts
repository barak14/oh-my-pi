import { describe, expect, it } from "bun:test";
import { rewriteUnlinkedFileDiagnostics } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import type { Diagnostic } from "@oh-my-pi/pi-coding-agent/lsp/types";

/** Verbatim rust-analyzer `unlinked-file` payload (nightly 1.99.0). */
function unlinkedDiagnostic(message = RA_MESSAGE): Diagnostic {
	return {
		message,
		severity: 4,
		code: "unlinked-file",
		source: "rust-analyzer",
		range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
	};
}

const RA_MESSAGE =
	"This file is not included anywhere in the module tree, so rust-analyzer can't offer IDE services.\n\nIf you're intentionally working on unowned files, you can silence this warning by adding \"unlinked-file\" to rust-analyzer.diagnostics.disabled in your settings.";

describe("rewriteUnlinkedFileDiagnostics", () => {
	it("replaces the settings boilerplate with the `mod` line that fixes it", () => {
		const [rewritten] = rewriteUnlinkedFileDiagnostics("/repo/crates/app/src/persist.rs", [unlinkedDiagnostic()]);
		expect(rewritten?.message).toBe(
			"Not in the module tree yet, so rust-analyzer does not analyze this file (no type errors will be reported for it): add `mod persist;` to the parent module.",
		);
		// Severity/code survive: the message is the only thing rewritten, so the
		// hint still renders as a hint and stays filterable by code.
		expect(rewritten?.severity).toBe(4);
		expect(rewritten?.code).toBe("unlinked-file");
	});

	it("names a `mod.rs` file after its directory, not `mod`", () => {
		const [rewritten] = rewriteUnlinkedFileDiagnostics("/repo/crates/app/src/store/mod.rs", [unlinkedDiagnostic()]);
		expect(rewritten?.message).toContain("add `mod store;`");
	});

	it("matches on code, not message text — other builds' wording rewrites identically", () => {
		const [rewritten] = rewriteUnlinkedFileDiagnostics("/repo/src/persist.rs", [
			unlinkedDiagnostic("This file is not included in any crates, so rust-analyzer can't offer IDE services."),
		]);
		expect(rewritten?.message).toContain("add `mod persist;`");
	});

	it("leaves diagnostics that merely mention crates alone", () => {
		const unrelated: Diagnostic = {
			message: "This file is not included in any crates",
			severity: 1,
			code: "E0433",
			range: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } },
		};
		const input = [unrelated];
		// Same array back: no allocation when nothing matches.
		expect(rewriteUnlinkedFileDiagnostics("/repo/src/persist.rs", input)).toBe(input);
	});

	it("rewrites only the unlinked entry in a mixed set", () => {
		const other: Diagnostic = {
			message: "unused variable: `x`",
			severity: 2,
			code: "unused_variables",
			range: { start: { line: 5, character: 8 }, end: { line: 5, character: 9 } },
		};
		const result = rewriteUnlinkedFileDiagnostics("/repo/src/persist.rs", [unlinkedDiagnostic(), other]);
		expect(result[0]?.message).toContain("add `mod persist;`");
		expect(result[1]).toBe(other);
	});
});
