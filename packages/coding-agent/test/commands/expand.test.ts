import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import {
	type ExpandCommandSession,
	type ExpandCommandUi,
	executeExpandCommand,
} from "@oh-my-pi/pi-coding-agent/commands/expand";
import {
	type ChainRun,
	composeSummaryBlock,
	detectChainRuns,
} from "@oh-my-pi/pi-coding-agent/session/tool-chain-summarizer";

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function asstToolCalls(name: string, id: string, ts = 1000): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: { i: id } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: ts,
	};
}

function toolRes(toolCallId: string, toolName: string, ts = 1000): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: `result ${toolCallId}` }],
		isError: false,
		timestamp: ts,
	};
}

function buildArchivedRun(count: number): ChainRun {
	const messages: AgentMessage[] = [];
	for (let i = 0; i < count; i++) {
		const id = `tc${i}`;
		messages.push(asstToolCalls("read", id, 1000 + i));
		messages.push(toolRes(id, "read", 1000 + i));
	}
	const runs = detectChainRuns(messages, { threshold: 1 });
	return runs[0];
}

class StubSession implements ExpandCommandSession {
	#runs = new Map<string, ChainRun>();
	add(run: ChainRun): void {
		this.#runs.set(run.runId, run);
	}
	getArchivedChain = (id: string): ChainRun | undefined => this.#runs.get(id);
	listArchivedChains = (): ChainRun[] => Array.from(this.#runs.values());
}

class StubUi implements ExpandCommandUi {
	statusMessages: string[] = [];
	errorMessages: string[] = [];
	showStatus(message: string): void {
		this.statusMessages.push(message);
	}
	showError(message: string): void {
		this.errorMessages.push(message);
	}
}

describe("/expand command", () => {
	it("returns the archived chain for a known runId", () => {
		const session = new StubSession();
		const run = buildArchivedRun(3);
		session.add(run);
		const ui = new StubUi();
		const result = executeExpandCommand(run.runId, session, ui);
		expect(result.kind).toBe("expanded");
		if (result.kind !== "expanded") throw new Error("unreachable");
		expect(result.runId).toBe(run.runId);
		expect(result.toolCallCount).toBe(run.toolCallCount);
		expect(ui.statusMessages).toHaveLength(1);
		expect(ui.statusMessages[0]).toContain(run.runId);
		expect(ui.statusMessages[0]).toContain("read");
		expect(ui.errorMessages).toHaveLength(0);
	});

	it("returns a friendly not-found result for an unknown runId", () => {
		const session = new StubSession();
		session.add(buildArchivedRun(2));
		const ui = new StubUi();
		const result = executeExpandCommand("chain-bogus-deadbeef", session, ui);
		expect(result).toEqual({ kind: "not-found", runId: "chain-bogus-deadbeef" });
		expect(ui.errorMessages).toHaveLength(1);
		expect(ui.errorMessages[0]).toContain("Unknown chain id");
		expect(ui.statusMessages).toHaveLength(0);
	});

	it("lists archived runs when called without an argument", () => {
		const session = new StubSession();
		const a = buildArchivedRun(2);
		const b = buildArchivedRun(3);
		// Mutate b's runId so the two are distinct (the helper builds the same ids).
		const bUnique: ChainRun = { ...b, runId: `${b.runId}-b` };
		session.add(a);
		session.add(bUnique);
		const ui = new StubUi();
		const result = executeExpandCommand("", session, ui);
		expect(result.kind).toBe("list");
		if (result.kind !== "list") throw new Error("unreachable");
		expect(result.runs).toHaveLength(2);
		expect(ui.statusMessages).toHaveLength(1);
		expect(ui.statusMessages[0]).toContain(a.runId);
		expect(ui.statusMessages[0]).toContain(bUnique.runId);
	});

	it("reports empty when no chains have been archived", () => {
		const session = new StubSession();
		const ui = new StubUi();
		const result = executeExpandCommand("", session, ui);
		expect(result).toEqual({ kind: "empty" });
		expect(ui.statusMessages).toHaveLength(1);
		expect(ui.statusMessages[0]).toContain("No tool-chain summaries");
	});

	it("integrates with composeSummaryBlock — archived runs round-trip via /expand", () => {
		const session = new StubSession();
		const run = buildArchivedRun(4);
		const block = composeSummaryBlock(run, "digest text", {
			model: "smol/x",
			tokensIn: 0,
			tokensOut: 0,
			durationMs: 0,
		});
		session.add(block.archived);
		const ui = new StubUi();
		const result = executeExpandCommand(run.runId, session, ui);
		expect(result.kind).toBe("expanded");
		expect(ui.statusMessages[0]).toContain(`${run.toolCallCount} calls`);
	});
});
