/**
 * Parse a HIDL target spec into a structured form.
 *
 * Accepted shapes:
 *
 *   - `IComposer`                                    short name (may be ambiguous across versions)
 *   - `android.hardware.graphics.composer@2.2::IComposer`   versioned FQN
 *
 * Pure: no I/O.
 *
 * Method-level targets (`IComposer.createClient`) are NOT accepted in
 * v1 — declaration / implementations operate at interface granularity,
 * matching iolaus's behaviour.
 */

const VERSIONED_FQN_RE = /^([\w.]+)@(\d+)\.(\d+)::([A-Za-z_]\w*)$/;
const SHORT_NAME_RE = /^[A-Za-z_]\w*$/;

export interface ParsedHidlTarget {
	/** Versioned FQN — `<pkg>@<v>::<Name>`. Empty when only a short name was given. */
	fqn: string;
	/** Just the interface short name (`IComposer`). Always populated. */
	shortName: string;
	/** True when the input gave a versioned FQN; false when it was a bare short name. */
	versioned: boolean;
}

export type ParseHidlTargetResult = ParsedHidlTarget | { error: string };

export function parseHidlTarget(target: string): ParseHidlTargetResult {
	const trimmed = target.trim();
	if (trimmed.length === 0) {
		return { error: "HIDL target is empty." };
	}

	const versionedMatch = VERSIONED_FQN_RE.exec(trimmed);
	if (versionedMatch) {
		const [, pkg, major, minor, name] = versionedMatch;
		return {
			fqn: `${pkg}@${major}.${minor}::${name}`,
			shortName: name!,
			versioned: true,
		};
	}

	if (trimmed.includes("@") || trimmed.includes("::")) {
		return {
			error: `Cannot parse '${trimmed}' as a HIDL target. Use 'pkg@<major>.<minor>::IName' or just 'IName'.`,
		};
	}

	if (!SHORT_NAME_RE.test(trimmed)) {
		return {
			error: `'${trimmed}' is not a valid HIDL interface name. Use a bare identifier ('IComposer') or a versioned FQN ('pkg@1.0::IName').`,
		};
	}

	return { fqn: "", shortName: trimmed, versioned: false };
}
