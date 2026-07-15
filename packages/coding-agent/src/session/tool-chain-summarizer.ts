/**
 * Tool-chain summarization helpers.
 *
 * Pure module — no globals, no side effects. The consumer is
 * `agent-session.ts#tryCompactChain`, which detects ≥N consecutive tool
 * calls in `agent.state.messages` at the next-assistant-turn boundary and
 * replaces them with a model-generated digest. The original chain is
 * archived on the session so the `/expand <runId>` slash command can
 * restore it on demand.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { CustomMessage } from "./messages";

/** Configuration for chain detection. */
export interface ChainDetectorConfig {
	/** Minimum number of tool calls in a run before it qualifies for compaction. */
	threshold: number;
	/** Optional floor: chain must span at least this long to be worth summarizing. */
	minDurationMs?: number;
}

/** A detected, complete chain run inside a message list. */
export interface ChainRun {
	/** Index of the first message belonging to this run (within the original list). */
	startIndex: number;
	/** Index of the last message belonging to this run. */
	endIndex: number;
	/** Contiguous slice of messages that form this run. */
	messages: AgentMessage[];
	/** Number of distinct tool calls in this run. */
	toolCallCount: number;
	/** Stable id for `/expand <id>` lookup. */
	runId: string;
}

/** Custom-message details payload describing a compacted run. */
export interface ToolChainSummaryDetails {
	runId: string;
	model: string;
	tokensIn: number;
	tokensOut: number;
	durationMs: number;
	toolCallCount: number;
}

/** Result of composing a summary block. */
export interface SummaryBlock {
	/** New AgentMessage to append in place of the run. */
	message: CustomMessage<ToolChainSummaryDetails>;
	/** The original run kept for `/expand <runId>` restoration. */
	archived: ChainRun;
}

/** Custom-message type id used for compacted runs. */
export const TOOL_CHAIN_SUMMARY_CUSTOM_TYPE = "tool-chain-summary";

const ARG_PREVIEW_MAX = 240;
const RESULT_PREVIEW_MAX = 480;

// ─────────────────────────────────────────────────────────────────────────────
// Detection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Detect contiguous tool-call/result runs in a message list.
 *
 * A message participates in a run when it is either:
 *   - an assistant message whose content holds at least one `toolCall` and
 *     zero non-empty `text` blocks (the model produced no prose this turn),
 *     or
 *   - a `toolResult` message.
 *
 * Any other shape (user, developer, custom messages such as
 * `at-agent-result`, branchSummary, compactionSummary, or fileMention; an
 * assistant message with text content; or an assistant message with no tool
 * calls) breaks the run.
 *
 * Only **complete** runs are returned: a run whose final assistant
 * tool-call message is missing one or more paired `toolResult`s is
 * dropped from the result so the caller defers compaction until the
 * round-trip lands.
 */
export function detectChainRuns(messages: AgentMessage[], config: ChainDetectorConfig): ChainRun[] {
	const runs: ChainRun[] = [];
	if (messages.length === 0) return runs;
	const threshold = Math.max(1, Math.floor(config.threshold));
	const minDurationMs = config.minDurationMs ?? 0;

	let i = 0;
	while (i < messages.length) {
		if (!isChainParticipant(messages[i])) {
			i++;
			continue;
		}
		const start = i;
		let toolCallCount = 0;
		const pendingToolCallIds = new Set<string>();
		while (i < messages.length && isChainParticipant(messages[i])) {
			const m = messages[i];
			if (m.role === "assistant") {
				for (const block of m.content) {
					if (block.type === "toolCall") {
						pendingToolCallIds.add(block.id);
						toolCallCount++;
					}
				}
			} else if (m.role === "toolResult") {
				pendingToolCallIds.delete(m.toolCallId);
			}
			i++;
		}
		const end = i - 1;
		if (toolCallCount < threshold) continue;
		// Run must be complete: every tool call has a matching tool result.
		if (pendingToolCallIds.size > 0) continue;

		const slice = messages.slice(start, end + 1);
		const duration = runDurationMs(slice);
		if (duration < minDurationMs) continue;

		const runId = computeRunId(slice);
		runs.push({
			startIndex: start,
			endIndex: end,
			messages: slice,
			toolCallCount,
			runId,
		});
	}

	return runs;
}

function isChainParticipant(message: AgentMessage): boolean {
	if (message.role === "toolResult") return true;
	if (message.role !== "assistant") return false;
	let hasToolCall = false;
	let hasText = false;
	for (const block of message.content) {
		if (block.type === "toolCall") hasToolCall = true;
		else if (block.type === "text") {
			// Empty text deltas can leak through during streaming; only
			// non-empty prose breaks the run.
			if (block.text.trim().length > 0) hasText = true;
		}
	}
	return hasToolCall && !hasText;
}

function runDurationMs(messages: AgentMessage[]): number {
	let first: number | undefined;
	let last: number | undefined;
	for (const m of messages) {
		const ts = timestampOf(m);
		if (ts === undefined) continue;
		if (first === undefined || ts < first) first = ts;
		if (last === undefined || ts > last) last = ts;
	}
	if (first === undefined || last === undefined) return 0;
	return Math.max(0, last - first);
}

function timestampOf(message: AgentMessage): number | undefined {
	if ("timestamp" in message && typeof message.timestamp === "number") {
		return message.timestamp;
	}
	return undefined;
}

function computeRunId(messages: AgentMessage[]): string {
	const firstTs = timestampOf(messages[0]) ?? 0;
	// Stable hash over participating tool-call ids + tool-result ids — the
	// same archived run produces the same id every time.
	const parts: string[] = [];
	for (const m of messages) {
		if (m.role === "assistant") {
			for (const block of m.content) {
				if (block.type === "toolCall") parts.push(`c:${block.id}:${block.name}`);
			}
		} else if (m.role === "toolResult") {
			parts.push(`r:${m.toolCallId}`);
		}
	}
	const fingerprint = Bun.hash.xxHash32(parts.join("|"), 0xc0ffee).toString(16).padStart(8, "0");
	return `chain-${firstTs}-${fingerprint}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Prompt building
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Render the chain into a string the summarizer prompt template embeds
 * via `{{toolChain}}`. Each tool call is rendered with its name and a
 * compact JSON args summary; each tool result is rendered with a length
 * indicator and a head-truncated text preview.
 *
 * The renderer never emits image bytes — only a count placeholder — so
 * prompt size stays bounded.
 */
export function buildSummaryPrompt(run: ChainRun): string {
	const lines: string[] = [];
	let callIndex = 0;
	for (const m of run.messages) {
		if (m.role === "assistant") {
			for (const block of m.content) {
				if (block.type === "toolCall") {
					callIndex++;
					lines.push(renderToolCall(callIndex, block));
				}
			}
		} else if (m.role === "toolResult") {
			lines.push(renderToolResult(m));
		}
	}
	return lines.join("\n");
}

function renderToolCall(index: number, call: ToolCall): string {
	let args: string;
	try {
		args = JSON.stringify(call.arguments);
	} catch {
		args = "<unserializable>";
	}
	if (args.length > ARG_PREVIEW_MAX) {
		args = `${args.slice(0, ARG_PREVIEW_MAX)}…`;
	}
	const intent = call.intent ? ` intent=${JSON.stringify(call.intent)}` : "";
	return `#${index} call ${call.name}${intent} args=${args}`;
}

function renderToolResult(result: ToolResultMessage): string {
	let text = "";
	let imageCount = 0;
	for (const block of result.content) {
		if (block.type === "text") {
			text += (text ? "\n" : "") + block.text;
		} else if (block.type === "image") {
			imageCount++;
		}
	}
	const status = result.isError ? "ERROR" : "ok";
	const fullLen = text.length;
	let preview = text;
	if (preview.length > RESULT_PREVIEW_MAX) {
		preview = `${preview.slice(0, RESULT_PREVIEW_MAX)}…`;
	}
	const imgSuffix = imageCount > 0 ? ` images=${imageCount}` : "";
	return `   → ${result.toolName} ${status} bytes=${fullLen}${imgSuffix}\n     ${preview.replace(/\n/g, "\n     ")}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Compose / restore
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compose the final summary block message that replaces the run in
 * agent-state context. The `runId` comes from the archived run, so two
 * calls with the same archived run produce the same id.
 */
export function composeSummaryBlock(
	run: ChainRun,
	summaryText: string,
	metadata: { model: string; tokensIn: number; tokensOut: number; durationMs: number },
): SummaryBlock {
	const lastMessage = run.messages[run.messages.length - 1];
	const lastTimestamp = timestampOf(lastMessage) ?? Date.now();
	const message: CustomMessage<ToolChainSummaryDetails> = {
		role: "custom",
		customType: TOOL_CHAIN_SUMMARY_CUSTOM_TYPE,
		content: summaryText,
		display: true,
		details: {
			runId: run.runId,
			model: metadata.model,
			tokensIn: metadata.tokensIn,
			tokensOut: metadata.tokensOut,
			durationMs: metadata.durationMs,
			toolCallCount: run.toolCallCount,
		},
		attribution: "agent",
		timestamp: lastTimestamp,
	};
	return { message, archived: run };
}

/**
 * Restore an archived run back into the message list at `replacedAt`.
 * `replacedAt` is the index of the synthetic summary block produced by
 * `composeSummaryBlock`; restore replaces that single block with the
 * original sequence. If the slot at `replacedAt` is not the matching
 * summary block, the archived run is inserted before that slot.
 */
export function restoreChainRun(messages: AgentMessage[], archived: ChainRun, replacedAt: number): AgentMessage[] {
	if (replacedAt < 0 || replacedAt > messages.length) {
		throw new RangeError(`restoreChainRun: replacedAt=${replacedAt} out of bounds`);
	}
	const head = messages.slice(0, replacedAt);
	const tail =
		replacedAt < messages.length && isSummaryFor(messages[replacedAt], archived.runId)
			? messages.slice(replacedAt + 1)
			: messages.slice(replacedAt);
	return [...head, ...archived.messages, ...tail];
}

function isSummaryFor(message: AgentMessage, runId: string): boolean {
	if (message.role !== "custom") return false;
	if (message.customType !== TOOL_CHAIN_SUMMARY_CUSTOM_TYPE) return false;
	const details = message.details as ToolChainSummaryDetails | undefined;
	return details?.runId === runId;
}
