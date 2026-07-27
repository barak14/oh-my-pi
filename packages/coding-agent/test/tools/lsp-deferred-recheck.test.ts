import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { DeferredDiagnosticsRecheck, FileDiagnosticsResult } from "@oh-my-pi/pi-coding-agent/lsp";
import { DeferredDiagnostics } from "@oh-my-pi/pi-coding-agent/lsp/deferred-diagnostics";
import { getDiagnosticsLedger } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics-ledger";
import type { DeferredDiagnosticsEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const FILE = "/repo/src/a.ts";
const OTHER = "/repo/src/b.ts";

const FORWARD_REF = "src/a.ts:3:7 [error] [typescript] Cannot find name 'NewThing'. (2304)";
const FORWARD_REF_ARITY = "src/a.ts:9:2 [error] [typescript] Expected 2 arguments, but got 1. (2554)";
const REGRESSION = "src/a.ts:5:1 [error] [typescript] Type 'string' is not assignable to type 'number'. (2322)";

function makeResult(messages: string[]): FileDiagnosticsResult {
	return { messages, summary: `${messages.length} error(s)`, errored: messages.length > 0 };
}

/**
 * Wrap a recheck stub so tests can await the exact promise the implementation
 * chained on. DeferredDiagnostics attaches its `.then` handler synchronously
 * inside `deferForRecheck`, before the test can await — so by FIFO microtask
 * order, awaiting the same promise resumes strictly after the handler ran.
 */
function trackedRecheck(fn: () => Promise<FileDiagnosticsResult | undefined>) {
	const calls: Array<Promise<FileDiagnosticsResult | undefined>> = [];
	const recheck: DeferredDiagnosticsRecheck = () => {
		const call = fn();
		calls.push(call);
		return call;
	};
	return { recheck, calls };
}

function makeHarness(deduplicate = true) {
	const entries: DeferredDiagnosticsEntry[] = [];
	const versions = new Map<string, number>();
	let epoch = 0;
	let enqueueGate = Promise.withResolvers<void>();
	const bump = (path: string): number => {
		const version = (versions.get(path) ?? 0) + 1;
		versions.set(path, version);
		epoch += 1;
		return version;
	};
	const session: ToolSession = {
		cwd: "/repo",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({}),
		queueDeferredDiagnostics: entry => {
			entries.push(entry);
			enqueueGate.resolve();
			enqueueGate = Promise.withResolvers<void>();
		},
		bumpFileMutationVersion: bump,
		getFileMutationVersion: path => versions.get(path) ?? 0,
		getGlobalMutationEpoch: () => epoch,
	};
	return {
		session,
		deferred: new DeferredDiagnostics(session, deduplicate),
		entries,
		editOtherFile: () => void bump(OTHER),
		/** Capture before triggering; resolves on the next queueDeferredDiagnostics call. */
		nextEnqueue: () => enqueueGate.promise,
	};
}

/** Deliver a late result through the real writethrough handle path. */
function inject(
	deferred: DeferredDiagnostics,
	result: FileDiagnosticsResult,
	recheck: DeferredDiagnosticsRecheck,
): void {
	const handle = deferred.begin(FILE);
	handle.finalize(undefined);
	handle.onDeferredDiagnostics(result, recheck);
}

describe("DeferredDiagnostics recheck", () => {
	it("delivers a forward-ref snapshot untouched when nothing else changed", () => {
		const { deferred, entries } = makeHarness();
		inject(deferred, makeResult([FORWARD_REF]), async () => makeResult([]));

		expect(entries).toHaveLength(1);
		expect(entries[0]!.isStale()).toBe(false);
		expect(entries[0]!.deferForRecheck()).toBe(false);
		expect(entries[0]!.commitForDelivery()).toEqual({ summary: "1 error(s)", messages: [FORWARD_REF] });
	});

	it("drops a forward-ref snapshot resolved by a cross-file edit after the recheck comes back clean", async () => {
		const { deferred, entries, editOtherFile } = makeHarness();
		const { recheck, calls } = trackedRecheck(async () => makeResult([]));
		inject(deferred, makeResult([FORWARD_REF, FORWARD_REF_ARITY]), recheck);

		editOtherFile();
		expect(entries[0]!.isStale()).toBe(false);
		expect(entries[0]!.deferForRecheck()).toBe(true);
		expect(calls).toHaveLength(1);
		await calls[0];

		// The clean recheck says nothing: the notice simply never reaches the model.
		expect(entries).toHaveLength(1);
	});

	it("re-enqueues still-broken forward refs and delivers them once the world is quiet", async () => {
		const { deferred, entries, editOtherFile, nextEnqueue } = makeHarness();
		const { recheck } = trackedRecheck(async () => makeResult([FORWARD_REF]));
		inject(deferred, makeResult([FORWARD_REF]), recheck);

		editOtherFile();
		const redeliveryArrived = nextEnqueue();
		expect(entries[0]!.deferForRecheck()).toBe(true);
		await redeliveryArrived;

		expect(entries).toHaveLength(2);
		const redelivered = entries[1]!;
		expect(redelivered.isStale()).toBe(false);
		// No further edits since the recheck: the entry now delivers as truth.
		expect(redelivered.deferForRecheck()).toBe(false);
		expect(redelivered.commitForDelivery()).toEqual({ summary: "1 error(s)", messages: [FORWARD_REF] });
	});

	it("delivers regression-tier snapshots promptly even after cross-file edits", () => {
		const { deferred, entries, editOtherFile } = makeHarness();
		const { recheck, calls } = trackedRecheck(async () => makeResult([]));
		inject(deferred, makeResult([REGRESSION, FORWARD_REF]), recheck);

		editOtherFile();
		expect(entries[0]!.deferForRecheck()).toBe(false);
		expect(calls).toHaveLength(0);
	});

	it("caps recheck cycles per mutation, then delivers the snapshot", async () => {
		const { deferred, entries, editOtherFile, nextEnqueue } = makeHarness();
		const { recheck } = trackedRecheck(async () => makeResult([FORWARD_REF]));
		inject(deferred, makeResult([FORWARD_REF]), recheck);

		for (let cycle = 0; cycle < 3; cycle++) {
			editOtherFile();
			const arrived = nextEnqueue();
			expect(entries[cycle]!.deferForRecheck()).toBe(true);
			await arrived;
			expect(entries).toHaveLength(cycle + 2);
		}
		editOtherFile();
		expect(entries[3]!.deferForRecheck()).toBe(false);
		expect(entries[3]!.commitForDelivery()).toEqual({ summary: "1 error(s)", messages: [FORWARD_REF] });
	});

	it("commits the dedup ledger at delivery, never at enqueue", () => {
		const { session, deferred, entries } = makeHarness();
		inject(deferred, makeResult([FORWARD_REF]), async () => makeResult([]));

		// The undelivered entry left no trace: an inline reduce for the same file
		// would still report the diagnostic in full.
		expect(getDiagnosticsLedger(session).hasFresh(FILE, [FORWARD_REF])).toBe(true);

		expect(entries[0]!.commitForDelivery()).toEqual({ summary: "1 error(s)", messages: [FORWARD_REF] });
		// Now it is committed: a second late arrival of the same identity is
		// skipped at enqueue.
		inject(deferred, makeResult([FORWARD_REF]), async () => makeResult([]));
		expect(entries).toHaveLength(1);
	});

	it("aborts an in-flight recheck when the same file is mutated again", async () => {
		const { deferred, entries, editOtherFile } = makeHarness();
		const gate = Promise.withResolvers<FileDiagnosticsResult | undefined>();
		inject(deferred, makeResult([FORWARD_REF]), () => gate.promise);

		editOtherFile();
		expect(entries[0]!.deferForRecheck()).toBe(true);

		// Same-file re-edit supersedes the entry and its pending recheck.
		deferred.begin(FILE);
		gate.resolve(makeResult([FORWARD_REF]));
		await gate.promise;

		expect(entries).toHaveLength(1);
		expect(entries[0]!.isStale()).toBe(true);
	});

	it("returns the raw snapshot from commitForDelivery when dedup is disabled", () => {
		const { deferred, entries } = makeHarness(false);
		inject(deferred, makeResult([FORWARD_REF]), async () => makeResult([]));
		inject(deferred, makeResult([FORWARD_REF]), async () => makeResult([]));

		// No ledger: duplicates enqueue and deliver verbatim.
		expect(entries).toHaveLength(2);
		expect(entries[1]!.commitForDelivery()).toEqual({ summary: "1 error(s)", messages: [FORWARD_REF] });
	});
});
