import { afterEach, describe, expect, it } from "bun:test";
import { __resetCleanupStateForTests, Reason, register, runShutdown } from "../src/postmortem";

describe("runShutdown", () => {
	afterEach(() => {
		__resetCleanupStateForTests();
	});

	it("force-exits when a registered cleanup callback hangs longer than the grace period", async () => {
		// Contract: a hung cleanup callback MUST NOT block process termination.
		// This is the regression for "I killed the terminal but bun keeps spinning".
		register("hang", () => new Promise<void>(() => {}));

		let exitCode: number | undefined;
		const start = performance.now();
		await runShutdown(Reason.SIGHUP, 129, {
			graceMs: 50,
			exit: code => {
				exitCode = code;
			},
			killSelf: () => {},
		});
		const elapsed = performance.now() - start;

		expect(exitCode).toBe(129);
		// Should bail at the grace deadline, not wait for the hung Promise.
		expect(elapsed).toBeLessThan(500);
	});

	it("calls exit after a fast cleanup callback completes within the grace period", async () => {
		let cleanupRan = false;
		register("fast", async () => {
			cleanupRan = true;
		});

		let exitCode: number | undefined;
		await runShutdown(Reason.SIGTERM, 143, {
			graceMs: 5_000,
			exit: code => {
				exitCode = code;
			},
			killSelf: () => {},
		});

		expect(cleanupRan).toBe(true);
		expect(exitCode).toBe(143);
	});

	it("propagates the requested exit code regardless of cleanup outcome", async () => {
		// Contract: exit code reflects the *signal*, not the cleanup result.
		// A failing/hanging cleanup MUST NOT change the exit code from the
		// signal-derived value (130 for SIGINT, 143 for SIGTERM, 129 for SIGHUP).
		register("throwing", () => {
			throw new Error("cleanup failed");
		});

		let exitCode: number | undefined;
		await runShutdown(Reason.SIGINT, 130, {
			graceMs: 100,
			exit: code => {
				exitCode = code;
			},
			killSelf: () => {},
		});

		expect(exitCode).toBe(130);
	});

	it("schedules the SIGKILL fallback timer (last-resort guard against blocked exit)", async () => {
		// Contract: even if process.exit itself blocks (libuv handles refusing to
		// release, etc.), a SIGKILL fires after FORCE_EXIT_DELAY_MS so the
		// process always dies on signal.
		let killSelfCalled = false;
		register("hang2", () => new Promise<void>(() => {}));

		await runShutdown(Reason.SIGHUP, 129, {
			graceMs: 25,
			exit: () => {
				// Don't actually exit — simulate process.exit blocking.
			},
			killSelf: () => {
				killSelfCalled = true;
			},
		});

		// Wait long enough for the FORCE_EXIT_DELAY_MS timer (1000ms in prod;
		// here we can't override it directly, so wait > 1s).
		await new Promise(r => setTimeout(r, 1_100));
		expect(killSelfCalled).toBe(true);
	});
});
