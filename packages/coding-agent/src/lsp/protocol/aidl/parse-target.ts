/**
 * Parse an AIDL target spec into a structured form.
 *
 * Accepted shapes:
 *
 *   - `IServiceManager`                        short name (may be ambiguous across packages)
 *   - `android.os.IServiceManager`             fully-qualified interface name
 *
 * Pure: no I/O. Modeled on `lsp/protocol/grpc/parse-target.ts`.
 */

const FQN_RE = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.([A-Za-z_]\w*)$/;
const SHORT_NAME_RE = /^[A-Za-z_]\w*$/;

export interface ParsedAidlTarget {
	/** Fully-qualified package (everything left of the final segment) when input is FQN, else null. */
	pkg: string | null;
	/** Interface short name. Always populated. */
	name: string;
	/** Reconstructed FQN (`<pkg>.<name>`) when pkg present, else the bare `name`. */
	fqn: string;
}

export type ParseAidlTargetResult = ParsedAidlTarget | { error: string };

export function parseAidlTarget(target: string): ParseAidlTargetResult {
	const trimmed = target.trim();
	if (trimmed.length === 0) {
		return { error: "AIDL target is empty." };
	}

	if (trimmed.includes(".")) {
		const m = FQN_RE.exec(trimmed);
		if (!m) {
			return {
				error: `Cannot parse '${trimmed}' as an AIDL target. Use 'pkg.sub.IName' or just 'IName'.`,
			};
		}
		const pkg = m[1] as string;
		const name = m[2] as string;
		return { pkg, name, fqn: `${pkg}.${name}` };
	}

	if (!SHORT_NAME_RE.test(trimmed)) {
		return {
			error: `'${trimmed}' is not a valid AIDL interface name. Use a bare identifier ('IServiceManager') or a fully-qualified name ('android.os.IServiceManager').`,
		};
	}

	return { pkg: null, name: trimmed, fqn: trimmed };
}
