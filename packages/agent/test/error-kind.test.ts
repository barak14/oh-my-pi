import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { classifyAssistantError } from "../src/error-kind";

function createUsage(input = 0): Usage {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createErrorMessage(errorMessage: string | undefined, opts: { input?: number } = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(opts.input ?? 0),
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
	};
}

describe("classifyAssistantError", () => {
	it("returns undefined when stopReason is not 'error'", () => {
		const msg: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			api: "openai-responses",
			provider: "openai",
			model: "mock",
			usage: createUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		expect(classifyAssistantError(msg)).toBeUndefined();
	});

	it("returns fatal when errorMessage is missing or empty", () => {
		expect(classifyAssistantError(createErrorMessage(undefined))).toEqual({ kind: "fatal" });
		expect(classifyAssistantError(createErrorMessage(""))).toEqual({ kind: "fatal" });
	});

	it("returns context_overflow without usedTokens when contextWindow is unset", () => {
		const msg = createErrorMessage("prompt is too long: 1000 tokens > 500 maximum");
		expect(classifyAssistantError(msg)).toEqual({ kind: "context_overflow" });
	});

	it("returns context_overflow with usedTokens when contextWindow is set and exceeded", () => {
		const msg = createErrorMessage("prompt is too long: 1000 tokens > 500 maximum", { input: 1000 });
		expect(classifyAssistantError(msg, 500)).toEqual({ kind: "context_overflow", usedTokens: 1000 });
	});

	it("returns usage_limit with the parsed retry-after when present", () => {
		const msg = createErrorMessage("usage limit reached, retry-after: 60");
		expect(classifyAssistantError(msg)).toEqual({ kind: "usage_limit", retryAfterMs: 60_000 });
	});

	it("returns usage_limit with the rate-limit backoff when no retry-after header is present", () => {
		const msg = createErrorMessage("quota exceeded");
		// QUOTA_EXHAUSTED → 30 minutes
		expect(classifyAssistantError(msg)).toEqual({ kind: "usage_limit", retryAfterMs: 30 * 60 * 1000 });
	});

	it("returns transient envelope for the Anthropic envelope-before-message_start pattern", () => {
		const msg = createErrorMessage("anthropic stream envelope error: connection closed before message_start");
		expect(classifyAssistantError(msg)).toEqual({ kind: "transient", reason: "envelope" });
	});

	it("returns transient rate_limit with retryAfterMs when retry-after is present alongside rate-limit text", () => {
		const msg = createErrorMessage("rate limit exceeded, retry-after-ms: 5000");
		expect(classifyAssistantError(msg)).toEqual({
			kind: "transient",
			retryAfterMs: 5000,
			reason: "rate_limit",
		});
	});

	it("returns fatal for an opaque non-classifiable error string", () => {
		const msg = createErrorMessage("some opaque error");
		expect(classifyAssistantError(msg)).toEqual({ kind: "fatal" });
	});
});
