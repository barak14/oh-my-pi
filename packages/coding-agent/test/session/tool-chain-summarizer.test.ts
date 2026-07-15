import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	buildSummaryPrompt,
	type ChainRun,
	composeSummaryBlock,
	detectChainRuns,
	restoreChainRun,
	TOOL_CHAIN_SUMMARY_CUSTOM_TYPE,
	type ToolChainSummaryDetails,
} from "@oh-my-pi/pi-coding-agent/session/tool-chain-summarizer";

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let nextCallSeq = 0;
function nextCallId(): string {
	nextCallSeq++;
	return `call_${nextCallSeq.toString(16).padStart(6, "0")}`;
}

interface ToolCallSpec {
	name: string;
	args?: Record<string, unknown>;
	id?: string;
}

function asstToolCalls(calls: ToolCallSpec[], timestamp = 1000): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map(c => ({
			type: "toolCall" as const,
			id: c.id ?? nextCallId(),
			name: c.name,
			arguments: c.args ?? {},
		})),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp,
	};
}

function asstText(text: string, timestamp = 1000): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp,
	};
}

function toolRes(toolCallId: string, toolName: string, text = "ok", timestamp = 1001): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp,
	};
}

function userMsg(text: string, timestamp = 1000): UserMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp,
	};
}

function atAgentResult(text: string, agent = "explore", timestamp = 1000): CustomMessage<{ agent: string }> {
	return {
		role: "custom",
		customType: "at-agent-result",
		content: text,
		display: true,
		details: { agent },
		attribution: "agent",
		timestamp,
	};
}

/** Build a simple chain of `count` paired tool-call/result messages. */
function buildPairedChain(count: number, baseTs = 1000, prefix = "p"): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (let i = 0; i < count; i++) {
		const id = `${prefix}_${i}`;
		messages.push(asstToolCalls([{ name: "read", args: { path: `/x/${i}` }, id }], baseTs + i));
		messages.push(toolRes(id, "read", `content ${i}`, baseTs + i));
	}
	return messages;
}

describe("detectChainRuns", () => {
	it("returns no runs for an empty list", () => {
		expect(detectChainRuns([], { threshold: 10 })).toEqual([]);
	});

	it("returns no runs when only user messages are present", () => {
		const msgs: AgentMessage[] = [userMsg("hi"), userMsg("again")];
		expect(detectChainRuns(msgs, { threshold: 1 })).toEqual([]);
	});

	it("does not produce a run below the threshold", () => {
		const msgs = buildPairedChain(9);
		expect(detectChainRuns(msgs, { threshold: 10 })).toEqual([]);
	});

	it("produces exactly one run at the threshold", () => {
		const msgs = buildPairedChain(10);
		const runs = detectChainRuns(msgs, { threshold: 10 });
		expect(runs).toHaveLength(1);
		expect(runs[0].toolCallCount).toBe(10);
		expect(runs[0].startIndex).toBe(0);
		expect(runs[0].endIndex).toBe(msgs.length - 1);
	});

	it("produces one run above the threshold", () => {
		const msgs = buildPairedChain(20);
		const runs = detectChainRuns(msgs, { threshold: 10 });
		expect(runs).toHaveLength(1);
		expect(runs[0].toolCallCount).toBe(20);
	});

	it("breaks the run at intervening assistant prose", () => {
		const a = buildPairedChain(6, 1000, "a");
		const b = buildPairedChain(6, 2000, "b");
		const msgs: AgentMessage[] = [...a, asstText("Found something. Let me dig deeper.", 1500), ...b];
		// Threshold 10: neither half meets the bar individually.
		expect(detectChainRuns(msgs, { threshold: 10 })).toEqual([]);
		// Threshold 5: each half forms its own run.
		const runs = detectChainRuns(msgs, { threshold: 5 });
		expect(runs).toHaveLength(2);
		expect(runs[0].toolCallCount).toBe(6);
		expect(runs[1].toolCallCount).toBe(6);
		expect(runs[0].endIndex).toBeLessThan(runs[1].startIndex);
	});

	it("breaks the run at an intervening user message", () => {
		const msgs: AgentMessage[] = [
			...buildPairedChain(5, 1000, "a"),
			userMsg("hold on"),
			...buildPairedChain(5, 2000, "b"),
		];
		const runs = detectChainRuns(msgs, { threshold: 5 });
		expect(runs).toHaveLength(2);
	});

	it("breaks the run at a sub-agent at-agent-result message", () => {
		const msgs: AgentMessage[] = [
			...buildPairedChain(5, 1000, "a"),
			atAgentResult("explore subagent finished", "explore", 1500),
			...buildPairedChain(5, 2000, "b"),
		];
		const runs = detectChainRuns(msgs, { threshold: 5 });
		expect(runs).toHaveLength(2);
		expect(runs[0].toolCallCount).toBe(5);
		expect(runs[1].toolCallCount).toBe(5);
	});

	it("does not return a run whose final tool call lacks a paired result", () => {
		const open: AgentMessage[] = [
			...buildPairedChain(9, 1000, "a"),
			// 10th tool call without a matching result yet
			asstToolCalls([{ name: "read", id: "open", args: { path: "/last" } }], 1100),
		];
		expect(detectChainRuns(open, { threshold: 10 })).toEqual([]);
	});

	it("treats empty-text content blocks as non-breaking (streaming artefacts)", () => {
		const id = "k1";
		const asstWithEmptyText: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: "   " },
				{ type: "toolCall", id, name: "read", arguments: { path: "/x" } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			usage: ZERO_USAGE,
			stopReason: "toolUse",
			timestamp: 1000,
		};
		const msgs: AgentMessage[] = [asstWithEmptyText, toolRes(id, "read")];
		const runs = detectChainRuns(msgs, { threshold: 1 });
		expect(runs).toHaveLength(1);
	});
});

describe("buildSummaryPrompt", () => {
	it("includes tool name and args summary per call", () => {
		const id = "tc1";
		const msgs: AgentMessage[] = [
			asstToolCalls([{ name: "read", args: { path: "/etc/hosts" }, id }], 1000),
			toolRes(id, "read", "127.0.0.1 localhost", 1000),
		];
		const runs = detectChainRuns(msgs, { threshold: 1 });
		const prompt = buildSummaryPrompt(runs[0]);
		expect(prompt).toContain("call read");
		expect(prompt).toContain("/etc/hosts");
		expect(prompt).toContain("read ok");
		expect(prompt).toContain("127.0.0.1 localhost");
	});

	it("truncates oversized result text and reports byte length", () => {
		const id = "tc2";
		const big = "x".repeat(2000);
		const msgs: AgentMessage[] = [
			asstToolCalls([{ name: "read", args: { path: "/big" }, id }], 1000),
			toolRes(id, "read", big, 1000),
		];
		const runs = detectChainRuns(msgs, { threshold: 1 });
		const prompt = buildSummaryPrompt(runs[0]);
		expect(prompt).toContain("bytes=2000");
		// Truncation marker must appear; the literal 2000-char run must NOT.
		expect(prompt).toContain("…");
		expect(prompt.length).toBeLessThan(big.length);
	});
});

describe("composeSummaryBlock", () => {
	it("produces a custom-typed message and a stable runId", () => {
		const msgs = buildPairedChain(3);
		const runs = detectChainRuns(msgs, { threshold: 1 });
		const run = runs[0];
		const meta = { model: "smol/x", tokensIn: 1000, tokensOut: 50, durationMs: 1200 };
		const first = composeSummaryBlock(run, "summary text", meta);
		const second = composeSummaryBlock(run, "summary text", meta);
		expect(first.message.role).toBe("custom");
		expect(first.message.customType).toBe(TOOL_CHAIN_SUMMARY_CUSTOM_TYPE);
		const details = first.message.details as ToolChainSummaryDetails;
		expect(details.runId).toBe(run.runId);
		expect(details.model).toBe("smol/x");
		expect(details.tokensIn).toBe(1000);
		expect(details.tokensOut).toBe(50);
		expect(details.durationMs).toBe(1200);
		expect(details.toolCallCount).toBe(3);
		// Stability across calls
		expect((second.message.details as ToolChainSummaryDetails).runId).toBe(details.runId);
	});
});

describe("restoreChainRun", () => {
	it("inserts the archived messages back at the given index, replacing the summary block", () => {
		const original = buildPairedChain(2);
		const surrounding: AgentMessage[] = [userMsg("question", 500), asstText("here's the answer", 5000)];
		const transcript: AgentMessage[] = [surrounding[0], ...original, surrounding[1]];

		const runs = detectChainRuns(transcript, { threshold: 1 });
		const run = runs[0];
		const block = composeSummaryBlock(run, "digest", { model: "m", tokensIn: 0, tokensOut: 0, durationMs: 0 });
		const compacted: AgentMessage[] = [surrounding[0], block.message, surrounding[1]];

		const restored = restoreChainRun(compacted, block.archived, 1);
		expect(restored).toHaveLength(transcript.length);
		expect(restored[0]).toBe(surrounding[0]);
		expect(restored[restored.length - 1]).toBe(surrounding[1]);
		// Middle should match the original chain in order
		for (let i = 0; i < original.length; i++) {
			expect(restored[i + 1]).toBe(original[i]);
		}
	});

	it("inserts in front of unrelated messages when replacedAt is not the matching summary", () => {
		const archived: ChainRun = {
			startIndex: 0,
			endIndex: 1,
			messages: buildPairedChain(1),
			toolCallCount: 1,
			runId: "chain-test-deadbeef",
		};
		const transcript: AgentMessage[] = [userMsg("a"), userMsg("b")];
		const restored = restoreChainRun(transcript, archived, 1);
		expect(restored).toHaveLength(transcript.length + archived.messages.length);
		expect(restored[0]).toBe(transcript[0]);
		expect(restored[1]).toBe(archived.messages[0]);
		expect(restored[2]).toBe(archived.messages[1]);
		expect(restored[3]).toBe(transcript[1]);
	});

	it("rejects out-of-range replacedAt", () => {
		const archived: ChainRun = {
			startIndex: 0,
			endIndex: 1,
			messages: buildPairedChain(1),
			toolCallCount: 1,
			runId: "chain-test-out-of-range",
		};
		expect(() => restoreChainRun([userMsg("a")], archived, -1)).toThrow();
		expect(() => restoreChainRun([userMsg("a")], archived, 5)).toThrow();
	});
});
