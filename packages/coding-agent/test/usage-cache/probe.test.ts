/**
 * Phase 3a contract tests for the R4 healthcheck probe.
 *
 * Critical contracts the resolver depends on:
 *
 * - Local providers (Ollama / llama.cpp / LM Studio / vLLM) probe via
 *   their discovery endpoint with a short timeout.
 * - HTTP < 500 → reachable. >= 500 or fetch error → unreachable.
 * - Unknown providers (cloud) → reachable, source: "unknown" (don't gate them).
 * - No base URL configured → unreachable.
 * - Concurrent ensure() calls coalesce to one fetch per provider.
 * - TTL: results within TTL reused; past TTL re-probed.
 * - get() is sync — undefined when un-primed or past TTL.
 */

import { describe, expect, it, mock } from "bun:test";
import {
	extractProviderId,
	isLocalProvider,
	LocalProbeCache,
	type ProbeResult,
} from "@oh-my-pi/pi-coding-agent/usage-cache";

function makeFetch(handler: (url: string) => Response | Promise<Response>): typeof globalThis.fetch {
	return mock(async (input: string | URL | Request, _init?: RequestInit) => {
		const url = typeof input === "string" ? input : input.toString();
		return handler(url);
	}) as unknown as typeof globalThis.fetch;
}

function newCache(opts: {
	resolveBaseUrl?: (id: string) => string | undefined;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	ttlMs?: number;
	timeoutMs?: number;
}): LocalProbeCache {
	return new LocalProbeCache({
		resolveBaseUrl: opts.resolveBaseUrl ?? (() => "http://127.0.0.1:11434"),
		fetch: opts.fetch ?? makeFetch(() => new Response("", { status: 200 })),
		now: opts.now,
		ttlMs: opts.ttlMs,
		timeoutMs: opts.timeoutMs,
	});
}

describe("LocalProbeCache.ensure", () => {
	it("HTTP 200 → reachable: true, source: ok", async () => {
		const cache = newCache({ fetch: makeFetch(() => new Response("", { status: 200 })) });
		const result = await cache.ensure("ollama");
		expect(result.reachable).toBe(true);
		expect(result.source).toBe("ok");
	});

	it("HTTP 404 still counts as reachable (server is up)", async () => {
		const cache = newCache({ fetch: makeFetch(() => new Response("", { status: 404 })) });
		const result = await cache.ensure("ollama");
		expect(result.reachable).toBe(true);
		expect(result.source).toBe("ok");
	});

	it("HTTP 500 → reachable: false, source: unreachable", async () => {
		const cache = newCache({ fetch: makeFetch(() => new Response("", { status: 500 })) });
		const result = await cache.ensure("ollama");
		expect(result.reachable).toBe(false);
		expect(result.source).toBe("unreachable");
	});

	it("fetch throws → unreachable", async () => {
		const cache = newCache({
			fetch: makeFetch(() => {
				throw new Error("ECONNREFUSED");
			}),
		});
		const result = await cache.ensure("ollama");
		expect(result.reachable).toBe(false);
		expect(result.source).toBe("unreachable");
	});

	it("unknown provider (cloud) → reachable, source: unknown — let the chain advance", async () => {
		const fetcher = makeFetch(() => new Response("", { status: 200 }));
		const cache = newCache({ fetch: fetcher });
		const result = await cache.ensure("anthropic");
		expect(result.reachable).toBe(true);
		expect(result.source).toBe("unknown");
		// No fetch should fire for cloud providers.
		expect(fetcher).toHaveBeenCalledTimes(0);
	});

	it("no base URL configured → unreachable", async () => {
		const cache = newCache({ resolveBaseUrl: () => undefined });
		const result = await cache.ensure("ollama");
		expect(result.reachable).toBe(false);
		expect(result.source).toBe("unreachable");
	});

	it("hits the right path per local provider", async () => {
		const calls: string[] = [];
		const fetcher = makeFetch(url => {
			calls.push(url);
			return new Response("", { status: 200 });
		});
		const cache = newCache({ fetch: fetcher, resolveBaseUrl: () => "http://host:1" });

		await cache.ensure("ollama");
		await cache.ensure("llama.cpp");
		await cache.ensure("lm-studio");
		await cache.ensure("vllm");

		expect(calls).toContain("http://host:1/api/tags");
		expect(calls).toContain("http://host:1/v1/models");
		expect(calls.filter(c => c.endsWith("/v1/models"))).toHaveLength(3);
	});

	it("trailing slash on base URL does not double up", async () => {
		const calls: string[] = [];
		const fetcher = makeFetch(url => {
			calls.push(url);
			return new Response("", { status: 200 });
		});
		const cache = newCache({ fetch: fetcher, resolveBaseUrl: () => "http://host:1/" });
		await cache.ensure("ollama");
		expect(calls[0]).toBe("http://host:1/api/tags");
	});

	it("concurrent ensure() for the same provider coalesces to one fetch", async () => {
		let resolveFetch: ((r: Response) => void) | undefined;
		const fetcher = mock(
			() =>
				new Promise<Response>(resolve => {
					resolveFetch = resolve;
				}),
		) as unknown as typeof globalThis.fetch;

		const cache = newCache({ fetch: fetcher });
		const a = cache.ensure("ollama");
		const b = cache.ensure("ollama");
		const c = cache.ensure("ollama");

		// Fetcher started exactly once even with three concurrent calls.
		expect(fetcher).toHaveBeenCalledTimes(1);

		resolveFetch?.(new Response("", { status: 200 }));
		const [ra, rb, rc] = await Promise.all([a, b, c]);

		expect(ra.reachable).toBe(true);
		expect(rb).toEqual(ra);
		expect(rc).toEqual(ra);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("concurrent ensure() for different providers does not coalesce", async () => {
		const fetcher = makeFetch(() => new Response("", { status: 200 }));
		const cache = newCache({ fetch: fetcher });
		await Promise.all([cache.ensure("ollama"), cache.ensure("llama.cpp")]);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
});

describe("LocalProbeCache TTL", () => {
	it("re-uses cached result inside the TTL window", async () => {
		let now = 1_000_000;
		const fetcher = makeFetch(() => new Response("", { status: 200 }));
		const cache = newCache({ fetch: fetcher, now: () => now, ttlMs: 5_000 });

		await cache.ensure("ollama");
		now += 2_000;
		await cache.ensure("ollama");

		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("re-probes once past the TTL", async () => {
		let now = 1_000_000;
		const fetcher = makeFetch(() => new Response("", { status: 200 }));
		const cache = newCache({ fetch: fetcher, now: () => now, ttlMs: 5_000 });

		await cache.ensure("ollama");
		now += 6_000;
		await cache.ensure("ollama");

		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("get() returns undefined before any ensure()", () => {
		const cache = newCache({});
		expect(cache.get("ollama")).toBeUndefined();
	});

	it("get() returns undefined past TTL", async () => {
		let now = 1_000_000;
		const cache = newCache({ now: () => now, ttlMs: 5_000 });
		await cache.ensure("ollama");
		expect(cache.get("ollama")).toBeDefined();

		now += 10_000;
		expect(cache.get("ollama")).toBeUndefined();
	});

	it("get() returns the latest result after re-probe", async () => {
		let now = 1_000_000;
		let fail = false;
		const fetcher = makeFetch(() => {
			if (fail) throw new Error("down");
			return new Response("", { status: 200 });
		});
		const cache = newCache({ fetch: fetcher, now: () => now, ttlMs: 5_000 });

		await cache.ensure("ollama");
		expect(cache.get("ollama")?.reachable).toBe(true);

		fail = true;
		now += 6_000;
		await cache.ensure("ollama");

		const after = cache.get("ollama");
		expect(after?.reachable).toBe(false);
		expect(after?.source).toBe("unreachable");
	});
});

describe("module helpers", () => {
	it("isLocalProvider recognises the four local kinds", () => {
		expect(isLocalProvider("ollama")).toBe(true);
		expect(isLocalProvider("llama.cpp")).toBe(true);
		expect(isLocalProvider("lm-studio")).toBe(true);
		expect(isLocalProvider("vllm")).toBe(true);
	});

	it("isLocalProvider returns false for cloud / unknown providers", () => {
		expect(isLocalProvider("anthropic")).toBe(false);
		expect(isLocalProvider("openai-codex")).toBe(false);
		expect(isLocalProvider("github-copilot")).toBe(false);
		expect(isLocalProvider("Ollama")).toBe(false); // case-sensitive
		expect(isLocalProvider("")).toBe(false);
	});

	it("extractProviderId splits on first slash", () => {
		expect(extractProviderId("ollama/qwen3.6:27b")).toBe("ollama");
		expect(extractProviderId("github-copilot/claude-sonnet-4-5")).toBe("github-copilot");
		expect(extractProviderId("openai-codex/gpt-5.2-codex")).toBe("openai-codex");
	});

	it("extractProviderId trims whitespace before splitting", () => {
		expect(extractProviderId("  ollama/qwen3.6:27b  ")).toBe("ollama");
	});

	it("extractProviderId returns undefined for malformed inputs", () => {
		expect(extractProviderId("")).toBeUndefined();
		expect(extractProviderId("   ")).toBeUndefined();
		expect(extractProviderId("noslash")).toBeUndefined();
		expect(extractProviderId("/leadingslash")).toBeUndefined();
	});
});

// Type-level smoke check — the ProbeResult shape the resolver consumes.
const _shape: ProbeResult = { reachable: true, source: "ok", checkedAt: 0 };
void _shape;
