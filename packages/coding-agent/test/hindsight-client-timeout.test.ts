/**
 * Transport-level contract tests for HindsightApi#request.
 *
 * Defends two failure mappings the agent runtime relies on for liveness:
 *
 * 1. A request that exceeds the configured timeout MUST reject with a
 *    `HindsightError` whose message says "timed out" and whose `statusCode`
 *    is undefined. Without this, an unreachable backend hangs the agent for
 *    the OS-level connect timeout (~120s on Linux, indefinite on networks
 *    that swallow connect attempts e.g. WSL2/some corp proxies).
 *
 * 2. Non-timeout fetch failures (DNS, connection reset, etc.) MUST still
 *    surface as `HindsightError` with the generic "request failed" prefix
 *    so the timeout-mapping branch doesn't mask other transport errors.
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import { HindsightApi, HindsightError } from "@oh-my-pi/pi-coding-agent/hindsight/client";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("HindsightApi#request timeout", () => {
	it("maps an AbortSignal.timeout firing to a HindsightError whose message says 'timed out'", async () => {
		// Mimic Bun's real fetch: when init.signal aborts, reject with the
		// signal's `reason` (a DOMException named TimeoutError for
		// AbortSignal.timeout). A fetch that never resolves on its own would
		// also work, but listening to the signal also exercises that #request
		// actually plumbs the timeout signal through.
		const fakeFetch = ((_url: string | URL | Request, init?: RequestInit) => {
			return new Promise((_, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject((init.signal as AbortSignal).reason);
				});
			});
		}) as typeof globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(fakeFetch);

		const client = new HindsightApi({
			baseUrl: "http://localhost:8888",
			timeouts: { request: 50 },
		});

		const start = Date.now();
		let caught: unknown;
		try {
			await client.listMemories("bnk");
		} catch (err) {
			caught = err;
		}
		const elapsed = Date.now() - start;

		expect(caught).toBeInstanceOf(HindsightError);
		const err = caught as HindsightError;
		expect(err.message).toContain("timed out");
		expect(err.statusCode).toBeUndefined();
		// Sanity: should fire within ~one configured budget, not after a
		// minute. Generous upper bound so this isn't flaky on a slow CI host.
		expect(elapsed).toBeLessThan(2_000);
	});

	it("non-timeout fetch failures keep the generic 'request failed' message (regression guard)", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));

		const client = new HindsightApi({
			baseUrl: "http://localhost:8888",
			timeouts: { request: 5_000 },
		});

		let caught: unknown;
		try {
			await client.listMemories("bnk");
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(HindsightError);
		const err = caught as HindsightError;
		expect(err.message).toContain("request failed");
		expect(err.message).not.toContain("timed out");
		expect(err.statusCode).toBeUndefined();
	});
});
