/**
 * Parse a JNI target spec into a forward (Java → JNI) or reverse
 * (JNI → Java) resolution direction.
 *
 * Accepted forms:
 *   - `package.Class.method`     (forward)
 *   - `package.Class#method`     (forward, hash form)
 *   - `Java_<mangled>`           (reverse)
 *
 * Pure: no I/O.
 */

import { type JniNameSplit, parseJniName } from "./name-mangling";

export interface ParsedJniTarget {
	/** Direction of resolution. `forward` = Java → JNI; `reverse` = JNI → Java. */
	direction: "forward" | "reverse";
	/** When forward: dotted class FQN. When reverse: empty. */
	classFqn: string;
	/** When forward: method name. When reverse: empty. */
	methodName: string;
	/** When reverse: the original mangled symbol name. */
	jniName: string;
	/** When reverse: candidate Java splits ordered most-likely-first. */
	reverseCandidates: JniNameSplit[];
}

export type ParseJniTargetResult = ParsedJniTarget | { error: string };

export function parseJniTarget(target: string): ParseJniTargetResult {
	if (target.startsWith("Java_")) {
		const candidates = parseJniName(target);
		if (candidates.length === 0) {
			return { error: `JNI symbol '${target}' has no parsable Java FQN.method split.` };
		}
		return {
			direction: "reverse",
			classFqn: "",
			methodName: "",
			jniName: target,
			reverseCandidates: candidates,
		};
	}
	// Forward: split on the LAST `#` or `.`.
	const hashIdx = target.lastIndexOf("#");
	const dotIdx = target.lastIndexOf(".");
	const splitIdx = hashIdx > dotIdx ? hashIdx : dotIdx;
	if (splitIdx <= 0 || splitIdx >= target.length - 1) {
		return {
			error: `Cannot split '${target}' into class + method. Use 'package.Class.method' or 'package.Class#method'.`,
		};
	}
	const classFqn = target.slice(0, splitIdx);
	const methodName = target.slice(splitIdx + 1);
	return {
		direction: "forward",
		classFqn,
		methodName,
		jniName: "",
		reverseCandidates: [],
	};
}
