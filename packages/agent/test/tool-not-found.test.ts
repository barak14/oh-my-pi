import { describe, expect, it } from "bun:test";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { Message, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createAssistantMessage } from "./helpers";

class MockAssistantStream extends AssistantMessageEventStream {}

function createModel(): Model<"openai-responses"> {
	return buildModel({
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	});
}

function createUserMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

function makeEchoTool(name: string): AgentTool {
	const toolSchema = { type: "object", properties: { value: { type: "string" } } } as const;
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: toolSchema,
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	} as unknown as AgentTool;
}

async function runWithUnknownToolCall(tools: AgentTool[], unknownName: string): Promise<ToolResultMessage> {
	const context: AgentContext = {
		systemPrompt: [""],
		messages: [],
		tools,
	};
	const userPrompt: AgentMessage = createUserMessage("hi");
	const config: AgentLoopConfig = {
		model: createModel(),
		convertToLlm: identityConverter,
	};

	let callIndex = 0;
	const streamFn = (): MockAssistantStream => {
		const stream = new MockAssistantStream();
		queueMicrotask(() => {
			if (callIndex === 0) {
				const message = createAssistantMessage(
					[{ type: "toolCall", id: "tool-1", name: unknownName, arguments: {} }],
					"toolUse",
				);
				stream.push({ type: "done", reason: "toolUse", message });
			} else {
				const message = createAssistantMessage([{ type: "text", text: "done" }]);
				stream.push({ type: "done", reason: "stop", message });
			}
			callIndex++;
		});
		return stream;
	};

	const events: AgentEvent[] = [];
	const stream = agentLoop([userPrompt], context, config, undefined, streamFn);
	for await (const event of stream) {
		events.push(event);
	}

	const toolResult = events.find(
		(e): e is Extract<AgentEvent, { type: "message_start" }> =>
			e.type === "message_start" && e.message.role === "toolResult",
	);
	if (toolResult?.message.role !== "toolResult") {
		throw new Error("expected toolResult message_start event");
	}
	return toolResult.message;
}

describe("agentLoop unknown tool error", () => {
	it("includes a sorted, comma-separated list of available tools when the call name is unknown", async () => {
		const tools = [makeEchoTool("zeta"), makeEchoTool("alpha"), makeEchoTool("mike")];
		const result = await runWithUnknownToolCall(tools, "unknown_tool");

		expect(result.isError).toBe(true);
		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") return;
		const text = result.content[0].text;
		expect(text).toContain(`Tool "unknown_tool" not found.`);
		expect(text).toContain("Available tools: alpha, mike, zeta.");
	});

	it("reports `No tools are available.` when the tools collection is empty", async () => {
		const result = await runWithUnknownToolCall([], "ghost");

		expect(result.isError).toBe(true);
		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") return;
		const text = result.content[0].text;
		expect(text).toContain(`Tool "ghost" not found.`);
		expect(text).toContain("No tools are available.");
	});
});
