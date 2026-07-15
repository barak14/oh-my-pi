/**
 * `/expand <runId>` slash command — restore a tool-chain summary back to
 * its original run for human review.
 *
 * The handler is split out from `slash-commands/builtin-registry.ts` so
 * that:
 *   1. the registry stays focused on declarative metadata, and
 *   2. tests can exercise the handler against a synthetic
 *      `AgentSession`-shaped fixture without standing up a full TUI.
 */
import type { AgentSession } from "../session/agent-session";
import type { ChainRun } from "../session/tool-chain-summarizer";

/** Minimal session surface the `/expand` handler depends on. */
export interface ExpandCommandSession {
	getArchivedChain: AgentSession["getArchivedChain"];
	listArchivedChains: AgentSession["listArchivedChains"];
}

/** Status-line surface used to display the resolved expansion. */
export interface ExpandCommandUi {
	showStatus(message: string): void;
	showError(message: string): void;
}

/** Result codes returned for tests / audit. */
export type ExpandResult =
	| { kind: "expanded"; runId: string; toolCallCount: number; preview: string }
	| { kind: "list"; runs: ChainRun[] }
	| { kind: "not-found"; runId: string }
	| { kind: "empty" };

/**
 * Execute the command. Returns a structured result so tests can assert on
 * outcome shape without scraping prose. The `ui` surface is invoked for
 * the user-visible side effect; tests can pass a stub.
 */
export function executeExpandCommand(args: string, session: ExpandCommandSession, ui: ExpandCommandUi): ExpandResult {
	const runId = args.trim();
	if (runId.length === 0) {
		const runs = session.listArchivedChains();
		if (runs.length === 0) {
			ui.showStatus(NO_RUNS_MESSAGE);
			return { kind: "empty" };
		}
		ui.showStatus(formatList(runs));
		return { kind: "list", runs };
	}

	const archived = session.getArchivedChain(runId);
	if (!archived) {
		ui.showError(formatNotFound(runId, session.listArchivedChains()));
		return { kind: "not-found", runId };
	}

	const preview = formatExpansion(archived);
	ui.showStatus(preview);
	return { kind: "expanded", runId, toolCallCount: archived.toolCallCount, preview };
}

const NO_RUNS_MESSAGE = "No tool-chain summaries are archived in this session.";

function formatList(runs: ChainRun[]): string {
	const lines = ["Archived tool-chain runs (use `/expand <id>` to restore):"];
	for (const run of runs) {
		lines.push(`  ${run.runId}  (${run.toolCallCount} calls, ${run.messages.length} messages)`);
	}
	return lines.join("\n");
}

function formatNotFound(runId: string, runs: ChainRun[]): string {
	if (runs.length === 0) {
		return `Unknown chain id '${runId}'. ${NO_RUNS_MESSAGE}`;
	}
	const ids = runs.map(r => r.runId).join(", ");
	return `Unknown chain id '${runId}'. Known: ${ids}`;
}

function formatExpansion(run: ChainRun): string {
	const header = `Restored ${run.runId} (${run.toolCallCount} calls, ${run.messages.length} messages):`;
	const body: string[] = [];
	let callIndex = 0;
	for (const message of run.messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") {
					callIndex++;
					body.push(`  #${callIndex} ${block.name}`);
				}
			}
		} else if (message.role === "toolResult") {
			body.push(`     → ${message.toolName} ${message.isError ? "ERROR" : "ok"}`);
		}
	}
	return [header, ...body].join("\n");
}
