/**
 * Parse a gRPC service target spec into a structured form.
 *
 * Accepted shapes:
 *
 *   - `PaymentService`                    short name (may be ambiguous across packages)
 *   - `cloud.eftpos.PaymentService`       fully-qualified service name
 *
 * Pure: no I/O.
 * gRPC targets use a dotted package + PascalCase service shape with no
 * `@version::` segment.
 */

const FQN_RE = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.([A-Za-z_]\w*)$/;
const SHORT_NAME_RE = /^[A-Za-z_]\w*$/;

export interface ParsedGrpcTarget {
	/** Fully-qualified package (everything left of the final segment) when input is FQN, else null. */
	pkg: string | null;
	/** Service short name. Always populated. */
	name: string;
	/** Reconstructed FQN (`<pkg>.<name>`) when pkg present, else the bare `name`. */
	fqn: string;
}

export type ParseGrpcTargetResult = ParsedGrpcTarget | { error: string };

/** Parse `target` as either a fully-qualified or short gRPC service name. */
export function parseGrpcTarget(target: string): ParseGrpcTargetResult {
	const trimmed = target.trim();
	if (trimmed.length === 0) {
		return { error: "gRPC target is empty." };
	}

	if (trimmed.includes(".")) {
		const m = FQN_RE.exec(trimmed);
		if (!m) {
			return {
				error: `Cannot parse '${trimmed}' as a gRPC target. Use 'pkg.sub.ServiceName' or just 'ServiceName'.`,
			};
		}
		const pkg = m[1]!;
		const name = m[2]!;
		return { pkg, name, fqn: `${pkg}.${name}` };
	}

	if (!SHORT_NAME_RE.test(trimmed)) {
		return {
			error: `'${trimmed}' is not a valid gRPC service name. Use a bare identifier ('PaymentService') or a fully-qualified name ('cloud.eftpos.PaymentService').`,
		};
	}

	return { pkg: null, name: trimmed, fqn: trimmed };
}
