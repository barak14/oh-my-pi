import type { DeferredDiagnosticsEntry, ToolSession } from "../tools";
import { partitionMessages } from "./diagnostic-tiers";
import { getDiagnosticsLedger } from "./diagnostics-ledger";
import type { DeferredDiagnosticsRecheck, FileDiagnosticsResult, WritethroughDeferredHandle } from "./index";

/**
 * Cap on recheck cycles per mutation. Each cycle costs one background fetch
 * and delays the notice by one drain; past the cap the entry delivers as-is
 * (demoted rendering still applies) so an edit storm can't starve it forever.
 */
const MAX_RECHECKS_PER_MUTATION = 3;

/** Coordinates late LSP diagnostics for one mutation tool instance. */
export class DeferredDiagnostics {
	readonly #pendingFetches = new Map<string, AbortController>();
	readonly #fallbackVersions = new Map<string, number>();
	readonly #recheckCounts = new Map<string, number>();
	#fallbackEpoch = 0;

	constructor(
		private readonly session: ToolSession,
		private readonly deduplicate: boolean,
	) {}

	/** Begin a file mutation and return the handle consumed by LSP writethrough. */
	begin(path: string): WritethroughDeferredHandle {
		const existing = this.#pendingFetches.get(path);
		if (existing) {
			existing.abort();
			this.#pendingFetches.delete(path);
		}
		this.#recheckCounts.delete(path);

		const controller = new AbortController();
		const mutationVersion = this.#bumpVersion(path);
		return {
			onDeferredDiagnostics: (diagnostics, recheck) => {
				this.#pendingFetches.delete(path);
				this.#inject(path, diagnostics, mutationVersion, recheck);
			},
			signal: controller.signal,
			finalize: diagnostics => {
				if (!diagnostics) {
					this.#pendingFetches.set(path, controller);
				} else {
					controller.abort();
				}
			},
		};
	}

	#inject(
		path: string,
		diagnostics: FileDiagnosticsResult,
		mutationVersion: number,
		recheck: DeferredDiagnosticsRecheck,
	): void {
		const messages = diagnostics.messages ?? [];
		// Pure peek only — the ledger commit happens at delivery time
		// (commitForDelivery) so a dropped entry never marks identities seen.
		if (this.deduplicate && !getDiagnosticsLedger(this.session).hasFresh(path, messages)) return;

		const enqueueEpoch = this.session.getGlobalMutationEpoch?.() ?? this.#fallbackEpoch;
		// Forward-ref-only entries (unresolved symbol/arity — the residue of
		// mid-feature work) are the ones a later cross-file edit plausibly fixes;
		// anything containing a regression-tier message delivers promptly.
		const forwardRefsOnly = messages.length > 0 && partitionMessages(messages).regressions.length === 0;

		const entry: DeferredDiagnosticsEntry = {
			path,
			summary: diagnostics.summary ?? "",
			messages,
			errored: diagnostics.errored,
			isStale: () => this.#version(path) !== mutationVersion,
			deferForRecheck: () => {
				if (!forwardRefsOnly) return false;
				const epochNow = this.session.getGlobalMutationEpoch?.() ?? this.#fallbackEpoch;
				if (epochNow === enqueueEpoch) return false;
				return this.#beginRecheck(path, mutationVersion, recheck);
			},
			commitForDelivery: () => {
				if (!this.deduplicate) return { summary: diagnostics.summary ?? "", messages };
				const effective = getDiagnosticsLedger(this.session).reduce(path, diagnostics);
				if (effective.messages.length === 0) return null;
				return { summary: effective.summary ?? "", messages: effective.messages };
			},
		};
		this.session.queueDeferredDiagnostics?.(entry);
	}

	/**
	 * Drop the stale snapshot and re-fetch the file's current diagnostics in the
	 * background; the result re-enters {@link #inject} (fresh epoch), so a
	 * cross-file fix silently clears the notice while a still-real one is
	 * re-delivered truthfully at a later drain. Returns false once the per-path
	 * budget is spent, letting the caller deliver the snapshot instead.
	 */
	#beginRecheck(path: string, mutationVersion: number, recheck: DeferredDiagnosticsRecheck): boolean {
		const count = this.#recheckCounts.get(path) ?? 0;
		if (count >= MAX_RECHECKS_PER_MUTATION) return false;
		this.#recheckCounts.set(path, count + 1);

		this.#pendingFetches.get(path)?.abort();
		const controller = new AbortController();
		this.#pendingFetches.set(path, controller);
		void recheck(controller.signal)
			.then(diagnostics => {
				if (controller.signal.aborted) return;
				if (this.#pendingFetches.get(path) === controller) this.#pendingFetches.delete(path);
				// undefined = fetch failed (drop silently, matching the original
				// deferred fetch); empty = the forward refs resolved — say nothing.
				if (!diagnostics || diagnostics.messages.length === 0) return;
				this.#inject(path, diagnostics, mutationVersion, recheck);
			})
			.catch(() => {});
		return true;
	}

	#bumpVersion(path: string): number {
		this.#fallbackEpoch += 1;
		if (this.session.bumpFileMutationVersion) return this.session.bumpFileMutationVersion(path);
		const next = (this.#fallbackVersions.get(path) ?? 0) + 1;
		this.#fallbackVersions.set(path, next);
		return next;
	}

	#version(path: string): number {
		if (this.session.getFileMutationVersion) return this.session.getFileMutationVersion(path);
		return this.#fallbackVersions.get(path) ?? 0;
	}
}
