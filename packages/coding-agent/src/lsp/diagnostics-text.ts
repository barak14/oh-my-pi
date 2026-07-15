/**
 * Plain-text rendering of {@link FileDiagnosticsResult} for inclusion in
 * tool-result content seen by the agent.
 *
 * Why this exists:
 *   The TUI formatter in `tools/render-utils.ts` produces ANSI tree output
 *   for the human's terminal. Agent loops only see `content[].text` — the
 *   structured `details.diagnostics` sidecar is invisible to the model — so
 *   without an agent-side surface, post-edit diagnostics never reach the
 *   model and the writethrough fan-out is effectively silent for the agent.
 *
 * Design rules:
 *   - `undefined` input → empty string. The writethrough returns `undefined`
 *     when no LSP server handles the file (e.g. a markdown edit). Polluting
 *     output with "skipped" for every such edit is noise.
 *   - Clean result → one-line confirmation including `summary`. The summary
 *     carries the "OK (N pre-existing suppressed)" form so the model knows
 *     the file isn't necessarily clean — only the edit's blast radius is.
 *   - Non-clean → header + per-message lines + a separate importer block
 *     when present. Messages are emitted verbatim because the LSP module
 *     pre-formats them as `path:line:col [severity] [source] message (code)`
 *     which is already model-friendly and parseable.
 *   - Forward-ref tier (see diagnostic-tiers.ts) renders as one compact
 *     trailing block; totals stay honest.
 */

import { partitionMessages, renderForwardRefBlock } from "./diagnostic-tiers";
import type { FileDiagnosticsResult } from "./index";

/** Max regression messages rendered per importer before folding into `(+N more)`. */
const IMPORTER_MESSAGE_CAP = 5;

/**
 * Render a {@link FileDiagnosticsResult} as a plain-text block for the
 * agent. Returns `""` when there is nothing useful to surface.
 *
 * Output begins with two leading newlines so callers can append it directly
 * to existing content text without worrying about separators.
 */
export function formatDiagnosticsForAgent(diag: FileDiagnosticsResult | undefined): string {
	if (!diag) return "";

	const own = partitionMessages(diag.messages);
	const importerHits = (diag.importers ?? []).filter(imp => imp.messages.length > 0);
	const importerTiers = importerHits.map(imp => ({ imp, tiers: partitionMessages(imp.messages) }));
	const forwardRefs = [...own.forwardRefs, ...importerTiers.flatMap(t => t.tiers.forwardRefs)];
	const importerRegressions = importerTiers.filter(t => t.tiers.regressions.length > 0);

	const hasOwn = own.regressions.length > 0;
	const hasImporter = importerRegressions.length > 0;
	const summary = diag.summary?.trim() ?? "";
	const hasImporterSignals = (diag.importersUnchanged?.length ?? 0) > 0 || (diag.importersFixed?.length ?? 0) > 0;
	const indexingLines = (diag.indexing ?? []).map(
		name => `${name}: still indexing — diagnostics may be incomplete; they refresh automatically. Do not reload.`,
	);

	if (!hasOwn && !hasImporter && forwardRefs.length === 0 && !hasImporterSignals) {
		const head = summary ? `\n\nDiagnostics: ${summary}` : "";
		if (indexingLines.length > 0) {
			return `${head || "\n\nDiagnostics:"}\n${indexingLines.join("\n")}`;
		}
		return head;
	}

	const lines: string[] = [`\n\nDiagnostics: ${summary || (diag.errored ? "errors" : "warnings")}`];

	for (const message of own.regressions) {
		lines.push(`  ${message}`);
	}

	if (hasImporter) {
		lines.push("Importer diagnostics:");
		for (const { imp, tiers } of importerRegressions) {
			const sev = imp.errored ? "error" : "warning";
			lines.push(`  ${imp.file} (${sev}):`);
			for (const message of tiers.regressions.slice(0, IMPORTER_MESSAGE_CAP)) {
				lines.push(`    ${message}`);
			}
			if (tiers.regressions.length > IMPORTER_MESSAGE_CAP) {
				lines.push(`    (+${tiers.regressions.length - IMPORTER_MESSAGE_CAP} more)`);
			}
		}
	}

	if (diag.importersUnchanged && diag.importersUnchanged.length > 0) {
		lines.push(
			`${diag.importersUnchanged.length} importer(s) still failing (unchanged): ${diag.importersUnchanged.join(", ")}`,
		);
	}
	if (diag.importersFixed && diag.importersFixed.length > 0) {
		lines.push(`importers no longer failing: ${diag.importersFixed.join(", ")}`);
	}

	lines.push(...renderForwardRefBlock(forwardRefs));

	lines.push(...indexingLines);

	return lines.join("\n");
}
