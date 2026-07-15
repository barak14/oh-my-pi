/**
 * HIDL declaration runner.
 *
 * Walks the per-`cwd` `.hal` index, looks up the requested interface,
 * and reports its file:line:col, method count, and `extends` parent
 * (when present). Emits a clear ambiguity message when the bare short
 * name matches multiple versioned interfaces.
 */

import { getHidlIndex, type HidlIndex, type HidlIndexEntry } from "./index-scanner";
import { parseHidlTarget } from "./parse-target";
import type { HidlInterface } from "./parser";

export interface HidlDeclarationInput {
	target: string;
}

export interface HidlDeclarationContext {
	cwd: string;
	signal?: AbortSignal;
}

interface InterfaceMatch {
	entry: HidlIndexEntry;
	iface: HidlInterface;
}

export async function runHidlDeclaration(input: HidlDeclarationInput, ctx: HidlDeclarationContext): Promise<string> {
	const parsed = parseHidlTarget(input.target);
	if ("error" in parsed) return `hidl: ${parsed.error}`;

	const index = await getHidlIndex(ctx.cwd, ctx.signal);

	const matches = lookupMatches(index, parsed.fqn, parsed.shortName, parsed.versioned);
	if (matches.length === 0) return describeLookupFailure(input.target, index);
	if (matches.length > 1) return describeAmbiguous(matches);

	const { entry, iface } = matches[0]!;
	const lines: string[] = [
		`interface: ${iface.fqn}`,
		`  ${entry.file}:${iface.line}:${iface.col}`,
		`  methods: ${iface.methods.length}`,
	];
	if (iface.extends) lines.push(`  extends: ${iface.extends.raw}`);
	lines.push(
		``,
		`Tip: \`protocol(name: 'hidl', mode: 'implementations', target: '${iface.fqn}')\` finds the C++ stubs and concrete impls.`,
	);
	return lines.join("\n");
}

function lookupMatches(index: HidlIndex, fqn: string, shortName: string, versioned: boolean): InterfaceMatch[] {
	if (versioned) {
		const entry = index.byFqn.get(fqn);
		if (!entry) return [];
		const iface = entry.parsed.interfaces.find(i => i.fqn === fqn);
		return iface ? [{ entry, iface }] : [];
	}
	const bucket = index.byShortName.get(shortName);
	if (!bucket || bucket.length === 0) return [];
	const out: InterfaceMatch[] = [];
	for (const entry of bucket) {
		for (const iface of entry.parsed.interfaces) {
			if (iface.name === shortName) out.push({ entry, iface });
		}
	}
	return out;
}

function describeLookupFailure(target: string, index: HidlIndex): string {
	const lines: string[] = [`No HIDL interface named '${target}' in the workspace index.`];
	if (index.stats.filesScanned === 0) {
		lines.push(
			`The HIDL index is empty — no .hal files found under ${index.entries.length === 0 ? "the workspace" : "the configured roots"}.`,
			`If this tree expects HIDL definitions to live in a sibling repo (e.g. \`hardware/interfaces/\`),`,
			`run this from the repo that contains them, or copy/symlink them into the workspace.`,
		);
	} else {
		lines.push(
			`Scanned ${index.stats.filesScanned} .hal file(s); ${index.stats.interfaces} interface(s) indexed.`,
			`If you have the same name at multiple versions, pass the versioned FQN ('pkg@<major>.<minor>::IName').`,
		);
	}
	return lines.join("\n");
}

function describeAmbiguous(matches: InterfaceMatch[]): string {
	const lines: string[] = [`Ambiguous HIDL name — ${matches.length} matching versioned interface(s):`];
	for (const m of matches) {
		lines.push(`  - ${m.iface.fqn}    (${m.entry.file}:${m.iface.line})`);
	}
	lines.push(`Pass the full versioned FQN ('pkg@<major>.<minor>::IName') to disambiguate.`);
	return lines.join("\n");
}
