/**
 * AIDL declaration runner.
 *
 * Resolves an interface / parcelable target via the workspace `.aidl`
 * index and reports its file:line:col, method count (with oneway flag,
 * for interfaces) and — for interfaces — the 6-stub catalog the
 * `implementations` runner will pivot through next.
 */

import { type AidlIndex, getAidlIndex, toAidlIndexView } from "./index-scanner";
import { parseAidlTarget } from "./parse-target";
import type { AidlInterface } from "./parser";
import { type AidlLookup, lookupByName } from "./resolver";
import { stubNamesFor } from "./stub-names";

export interface AidlDeclarationInput {
	target: string;
}

export interface AidlDeclarationContext {
	cwd: string;
	signal?: AbortSignal;
}

export async function runAidlDeclaration(input: AidlDeclarationInput, ctx: AidlDeclarationContext): Promise<string> {
	const parsed = parseAidlTarget(input.target);
	if ("error" in parsed) return `aidl: ${parsed.error}`;

	const index = await getAidlIndex(ctx.cwd, ctx.signal);
	const view = toAidlIndexView(index);
	const lookup = lookupByName(view, parsed.fqn);
	if (!lookup) return describeLookupFailure(input.target, index);
	if ("ambiguous" in lookup) return describeAmbiguous(lookup.ambiguous);

	const decl = lookup.decl;
	const filePath = lookup.file.path ?? "?";
	const kindLabel = decl.kind === "interface" ? "interface" : "parcelable";
	const lines: string[] = [`${kindLabel}: ${decl.fqn}`, `  ${filePath}:${decl.line}:${decl.col}`];

	if (decl.kind === "interface") {
		appendInterfaceBody(lines, decl);
	}

	return lines.join("\n");
}

function appendInterfaceBody(lines: string[], iface: AidlInterface): void {
	if (iface.oneway) lines.push(`  (oneway)`);
	lines.push(`  methods: ${iface.methods.length}`);
	for (const m of iface.methods) {
		const onewayMark = m.oneway && !iface.oneway ? " (oneway)" : "";
		const params = m.params
			.map(p => `${p.direction ? `${p.direction} ` : ""}${formatType(p.type)} ${p.name}`)
			.join(", ");
		lines.push(`    ${formatType(m.returnType)} ${m.name}(${params})${onewayMark}`);
	}
	lines.push(``, `Generated stub classes (per language):`);
	for (const stub of stubNamesFor(iface)) {
		lines.push(`  - ${stub.fqn}  (${stub.language}/${stub.kind}, ${stub.role})`);
	}
	lines.push(
		``,
		`Tip: \`protocol(name: 'aidl', mode: 'implementations', target: '${iface.fqn}')\` finds server-side impls;`,
		`     \`mode: 'callSites'\` (with \`method\`) finds client-side callers of a specific method.`,
	);
}

function formatType(t: { qname: string; generics: { qname: string }[]; array: boolean }): string {
	const generics = t.generics.length > 0 ? `<${t.generics.map(g => g.qname).join(", ")}>` : "";
	const arr = t.array ? "[]" : "";
	return `${t.qname}${generics}${arr}`;
}

function describeLookupFailure(target: string, index: AidlIndex): string {
	const lines: string[] = [`No AIDL interface or parcelable named '${target}' in the workspace index.`];
	if (index.stats.filesScanned === 0) {
		lines.push(
			`The AIDL index is empty — no .aidl files found in this workspace.`,
			`If your tree expects .aidl files to live under specific subtrees, drop a \`.omp/scope.yaml\` at the workspace root with \`indexedRoots:\` pointing at them.`,
		);
	} else {
		lines.push(
			`Scanned ${index.stats.filesScanned} .aidl file(s); ${index.stats.interfaces} interface(s) + ${index.stats.parcelables} parcelable(s) indexed.`,
			`If the target lives under a different package, pass the fully-qualified name ('pkg.sub.IName').`,
		);
	}
	return lines.join("\n");
}

function describeAmbiguous(matches: ReadonlyArray<AidlLookup>): string {
	const lines: string[] = [`Ambiguous AIDL name — ${matches.length} matching declaration(s) across packages:`];
	for (const m of matches) {
		const filePath = m.file.path ?? "?";
		const kind = m.decl.kind === "interface" ? "interface" : "parcelable";
		lines.push(`  - ${m.decl.fqn}  (${kind}, ${filePath}:${m.decl.line})`);
	}
	lines.push(`Re-query with the fully-qualified name to disambiguate.`);
	return lines.join("\n");
}
