/**
 * Two-tier classification of pre-formatted diagnostic messages.
 *
 * Forward-ref tier = codes indicating references to symbols/overloads that
 * don't exist (yet) — the expected residue of mid-feature work. Everything
 * else (type mismatches, syntax errors, lint) is regression tier and renders
 * verbatim. Demotion compresses, never hides: callers keep totals intact.
 *
 * Operates on the string format produced by `utils.ts#formatDiagnostic`:
 *   `path:line:col [severity] [source] message (code)`
 * The trailing `(code)` is the classification key. This format is already
 * load-bearing (see diagnostics-ledger.ts identity regex); tests pin it.
 *
 * Codes table is conservative: unknown codes → regression tier, so drift
 * across server versions degrades to today's verbosity, never to hiding.
 */

/** Max forward-ref lines rendered before folding into `(+N more)`. */
export const FORWARD_REF_BLOCK_CAP = 8;

/** Trailing `(CODE)` suffix appended by formatDiagnostic. */
const TRAILING_CODE_RE = /\(([A-Za-z0-9][A-Za-z0-9_.-]*)\)\s*$/;

/**
 * Unresolved-symbol / arity code families per server ecosystem.
 * TS servers emit bare numeric codes (`(2304)`), C# emits `CSxxxx`,
 * rust-analyzer `Exxxx`, gopls PascalCase names, pyright `reportXxx`.
 */
const FORWARD_REF_CODES: Record<string, true> = {
	// typescript — unresolved name/member
	2304: true,
	2552: true,
	2339: true,
	2551: true,
	// typescript — arity
	2554: true,
	2555: true,
	// C# — unresolved name/type/member
	CS0103: true,
	CS0246: true,
	CS1061: true,
	CS0117: true,
	// C# — arity / missing required parameter
	CS1501: true,
	CS1729: true,
	CS7036: true,
	// rust
	E0425: true,
	E0433: true,
	E0412: true,
	E0061: true,
	// gopls
	UndeclaredName: true,
	WrongArgCount: true,
	MissingFieldOrMethod: true,
	// pyright
	reportUndefinedVariable: true,
	reportAttributeAccessIssue: true,
	reportCallIssue: true,
};

/** Extract the trailing parenthesized diagnostic code, or null. */
export function extractDiagnosticCode(message: string): string | null {
	const match = TRAILING_CODE_RE.exec(message);
	return match ? match[1]! : null;
}

export interface TieredMessages {
	regressions: string[];
	forwardRefs: string[];
}

/** Partition formatted messages into regression/forward-ref tiers. */
export function partitionMessages(messages: readonly string[]): TieredMessages {
	const regressions: string[] = [];
	const forwardRefs: string[] = [];
	for (const message of messages) {
		const code = extractDiagnosticCode(message);
		if (code !== null && FORWARD_REF_CODES[code] === true) {
			forwardRefs.push(message);
		} else {
			regressions.push(message);
		}
	}
	return { regressions, forwardRefs };
}

/**
 * Render the compact forward-ref block: header + up to `cap` indented
 * message lines + `(+N more)`. Empty input → empty array.
 */
export function renderForwardRefBlock(forwardRefs: readonly string[], cap: number = FORWARD_REF_BLOCK_CAP): string[] {
	if (forwardRefs.length === 0) return [];
	const lines = [
		`${forwardRefs.length} unresolved/arity diagnostics — expected if mid-feature, must be zero when done:`,
	];
	for (const message of forwardRefs.slice(0, cap)) {
		lines.push(`  ${message}`);
	}
	if (forwardRefs.length > cap) {
		lines.push(`  (+${forwardRefs.length - cap} more)`);
	}
	return lines;
}

/**
 * Flat feedback transform: regressions verbatim, then the forward-ref block.
 * Identity when nothing demotes. Used by surfaces that render a flat message
 * list (late-notice template).
 */
export function tierMessagesForFeedback(messages: readonly string[]): string[] {
	const { regressions, forwardRefs } = partitionMessages(messages);
	if (forwardRefs.length === 0) return [...messages];
	return [...regressions, ...renderForwardRefBlock(forwardRefs)];
}
