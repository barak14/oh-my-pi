import type { FileDiagnosticsResult, ImporterDiagnostics } from "./index";
import { summarizeDiagnosticMessages } from "./utils";

const DIAGNOSTIC_LOCATION_PREFIX_RE = /^.*?:\d+:\d+\s+/;

export function diagnosticIdentity(message: string): string {
	return message.replace(DIAGNOSTIC_LOCATION_PREFIX_RE, "");
}

export class DiagnosticsLedger {
	readonly #seen = new Map<string, Set<string>>();
	/** editedPath → (importerFile → identity set) from the last reduce. */
	readonly #seenImporters = new Map<string, Map<string, Set<string>>>();

	/**
	 * Pure peek: would `reduce` surface anything new for these messages?
	 * Unlike {@link reduce} this never commits — late-diagnostics entries use
	 * it at enqueue time so a dropped (stale/rechecked) entry doesn't mark its
	 * identities as seen and suppress the same still-real diagnostics later.
	 */
	hasFresh(absPath: string, messages: readonly string[]): boolean {
		if (messages.length === 0) return false;
		const previous = this.#seen.get(absPath);
		if (!previous) return true;
		return messages.some(message => !previous.has(diagnosticIdentity(message)));
	}

	reduce(absPath: string, result: FileDiagnosticsResult): FileDiagnosticsResult {
		const previous = this.#seen.get(absPath);
		const currentIdentities = new Set<string>();
		const fresh: string[] = [];

		for (const message of result.messages) {
			const identity = diagnosticIdentity(message);
			currentIdentities.add(identity);
			if (!previous?.has(identity)) {
				fresh.push(message);
			}
		}

		if (currentIdentities.size === 0) {
			this.#seen.delete(absPath);
		} else {
			this.#seen.set(absPath, currentIdentities);
		}

		const importerView = this.#reduceImporters(absPath, result.importers);

		if (fresh.length === result.messages.length && importerView === null) {
			return result;
		}

		return {
			...result,
			messages: fresh.length === result.messages.length ? result.messages : fresh,
			...(fresh.length === result.messages.length ? {} : summarizeDiagnosticMessages(fresh)),
			...(importerView ?? {}),
		};
	}

	/**
	 * Dedupe the importer payload against the previous reduce for this file.
	 * Absent/empty importers on a run are treated as all-clear for previously
	 * seen importers (the fan-out re-scans hits each edit; absence ⇒ clean —
	 * imprecise only if fan-out was env-disabled mid-session).
	 * Returns null when there is nothing to change (first sighting with no
	 * history and nothing collapsed).
	 */
	#reduceImporters(
		absPath: string,
		importers: ImporterDiagnostics[] | undefined,
	): Pick<FileDiagnosticsResult, "importers" | "importersUnchanged" | "importersFixed"> | null {
		const previous = this.#seenImporters.get(absPath);
		const hits = importers ?? [];
		if (!previous && hits.length === 0) return null;

		const next = new Map<string, Set<string>>();
		const kept: ImporterDiagnostics[] = [];
		const unchanged: string[] = [];

		for (const imp of hits) {
			const identities = new Set(imp.messages.map(diagnosticIdentity));
			next.set(imp.file, identities);
			const before = previous?.get(imp.file);
			if (before && identities.size > 0 && [...identities].every(id => before.has(id))) {
				unchanged.push(imp.file);
				continue;
			}
			if (before) {
				const freshMessages = imp.messages.filter(m => !before.has(diagnosticIdentity(m)));
				kept.push({ ...imp, messages: freshMessages.length > 0 ? freshMessages : imp.messages });
			} else {
				kept.push(imp);
			}
		}

		const fixed = previous ? [...previous.keys()].filter(file => !next.has(file)).sort() : [];

		if (next.size === 0) {
			this.#seenImporters.delete(absPath);
		} else {
			this.#seenImporters.set(absPath, next);
		}

		if (!previous && kept.length === hits.length) return null;

		return {
			importers: kept.length > 0 ? kept : undefined,
			importersUnchanged: unchanged.length > 0 ? unchanged : undefined,
			importersFixed: fixed.length > 0 ? fixed : undefined,
		};
	}
}

export interface DiagnosticsLedgerOwner {
	diagnosticsLedger?: DiagnosticsLedger;
}

export function getDiagnosticsLedger(owner: DiagnosticsLedgerOwner): DiagnosticsLedger {
	owner.diagnosticsLedger ??= new DiagnosticsLedger();
	return owner.diagnosticsLedger;
}
