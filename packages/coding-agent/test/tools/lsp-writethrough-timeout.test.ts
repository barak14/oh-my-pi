/**
 * Contract tests for the writethrough timeout resolver.
 *
 * Resolution priority (highest first):
 *   1. OMP_LSP_WRITETHROUGH_TIMEOUT_MS env var
 *   2. options.timeoutMs (typically threaded from `lsp.writethroughTimeoutMs` setting)
 *   3. DEFAULT_WRITETHROUGH_TIMEOUT_MS
 *
 * Non-positive or non-finite values fall through to the next layer.
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import { DEFAULT_WRITETHROUGH_TIMEOUT_MS, resolveWritethroughTimeoutMs } from "@oh-my-pi/pi-coding-agent/lsp";

describe("resolveWritethroughTimeoutMs", () => {
	const originalEnv = process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS;

	afterEach(() => {
		if (originalEnv === undefined) {
			delete process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS;
		} else {
			process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS = originalEnv;
		}
		vi.restoreAllMocks();
	});

	it("returns the default when no env var and no option provided", () => {
		delete process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS;
		expect(resolveWritethroughTimeoutMs(undefined)).toBe(DEFAULT_WRITETHROUGH_TIMEOUT_MS);
	});

	it("returns the option when env var is unset", () => {
		delete process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS;
		expect(resolveWritethroughTimeoutMs(45_000)).toBe(45_000);
	});

	it("env var overrides the option", () => {
		process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS = "60000";
		expect(resolveWritethroughTimeoutMs(15_000)).toBe(60_000);
	});

	it("falls through to option when env var is non-numeric", () => {
		process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS = "not-a-number";
		expect(resolveWritethroughTimeoutMs(20_000)).toBe(20_000);
	});

	it("falls through to default when env var is zero or negative", () => {
		process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS = "0";
		expect(resolveWritethroughTimeoutMs(undefined)).toBe(DEFAULT_WRITETHROUGH_TIMEOUT_MS);

		process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS = "-100";
		expect(resolveWritethroughTimeoutMs(undefined)).toBe(DEFAULT_WRITETHROUGH_TIMEOUT_MS);
	});

	it("falls through to default when option is zero or negative", () => {
		delete process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS;
		expect(resolveWritethroughTimeoutMs(0)).toBe(DEFAULT_WRITETHROUGH_TIMEOUT_MS);
		expect(resolveWritethroughTimeoutMs(-1)).toBe(DEFAULT_WRITETHROUGH_TIMEOUT_MS);
	});

	it("falls through to default when option is non-finite", () => {
		delete process.env.OMP_LSP_WRITETHROUGH_TIMEOUT_MS;
		expect(resolveWritethroughTimeoutMs(Number.POSITIVE_INFINITY)).toBe(DEFAULT_WRITETHROUGH_TIMEOUT_MS);
		expect(resolveWritethroughTimeoutMs(Number.NaN)).toBe(DEFAULT_WRITETHROUGH_TIMEOUT_MS);
	});
});
