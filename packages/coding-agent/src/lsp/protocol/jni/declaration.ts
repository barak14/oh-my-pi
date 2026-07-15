/**
 * JNI declaration runner.
 *
 * Pure: takes a JNI target string and returns the canonical mangled
 * symbol name (forward) or the candidate Java FQN.method splits
 * (reverse). No I/O, no LSP — name mangling is the whole job here.
 */

import { javaToJniName } from "./name-mangling";
import { parseJniTarget } from "./parse-target";

export interface JniDeclarationInput {
	target: string;
}

export function runJniDeclaration(input: JniDeclarationInput): string {
	const parsed = parseJniTarget(input.target);
	if ("error" in parsed) return `jni: ${parsed.error}`;

	if (parsed.direction === "forward") {
		const shortName = javaToJniName(parsed.classFqn, parsed.methodName);
		return [
			`JNI export for ${parsed.classFqn}.${parsed.methodName}:`,
			`  short form: ${shortName}`,
			`  long form (overload): ${shortName}__<mangled-args>`,
			``,
			`Search the workspace for either name to find the C++ implementation.`,
			`Tip: \`protocol(name: 'jni', mode: 'implementations', target: '${parsed.classFqn}.${parsed.methodName}')\` runs that lookup automatically.`,
		].join("\n");
	}

	const lines: string[] = [
		`JNI symbol '${parsed.jniName}' has ${parsed.reverseCandidates.length} candidate Java split(s) (most-likely-first):`,
	];
	for (const cand of parsed.reverseCandidates) {
		lines.push(`  - ${cand.classFqn}.${cand.methodName}`);
	}
	lines.push(`Pick by which class actually exists in the workspace; the JNI symbol itself is structurally ambiguous.`);
	return lines.join("\n");
}
