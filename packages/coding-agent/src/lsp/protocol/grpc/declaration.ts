/**
 * gRPC declaration runner.
 *
 * Resolves a service / message / enum target via the workspace `.proto`
 * index and reports its file:line:col, RPC method list (with streaming
 * annotations) and — for services — the 11-stub catalog the
 * `implementations` runner will pivot through next.
 */

import { type GrpcIndex, getGrpcIndex, toProtoIndexView } from "./index-scanner";
import { parseGrpcTarget } from "./parse-target";
import type { ProtoEnumForward, ProtoMessageForward, ProtoService } from "./parser";
import { lookupByName, type ProtoLookup } from "./resolver";
import { stubNamesFor } from "./stub-names";

export interface GrpcDeclarationInput {
	target: string;
}

export interface GrpcDeclarationContext {
	cwd: string;
	signal?: AbortSignal;
}

export async function runGrpcDeclaration(input: GrpcDeclarationInput, ctx: GrpcDeclarationContext): Promise<string> {
	const parsed = parseGrpcTarget(input.target);
	if ("error" in parsed) return `grpc: ${parsed.error}`;

	const index = await getGrpcIndex(ctx.cwd, ctx.signal);
	const view = toProtoIndexView(index);
	const lookup = lookupByName(view, parsed.fqn);
	if (!lookup) return describeLookupFailure(input.target, index);
	if ("ambiguous" in lookup) return describeAmbiguous(lookup.ambiguous);

	const decl = lookup.decl;
	const filePath = lookup.file.path ?? "?";
	const kindLabel = decl.kind === "service" ? "service" : decl.kind === "message-forward" ? "message" : "enum";
	const lines: string[] = [`${kindLabel}: ${decl.fqn}`, `  ${filePath}:${decl.line}:${decl.col}`];

	if (decl.kind === "service") {
		appendServiceBody(lines, decl);
	}

	return lines.join("\n");
}

function appendServiceBody(lines: string[], svc: ProtoService): void {
	lines.push(`  methods: ${svc.methods.length}`);
	for (const m of svc.methods) {
		const stream = streamSuffix(m.clientStreaming, m.serverStreaming);
		lines.push(`    rpc ${m.name}(${m.requestType}) returns (${m.responseType})${stream}`);
	}
	lines.push(``, `Generated stub classes (per language):`);
	for (const stub of stubNamesFor(svc)) {
		lines.push(`  - ${stub.fqn}  (${stub.language}/${stub.kind}, ${stub.role})`);
	}
	lines.push(
		``,
		`Tip: \`protocol(name: 'grpc', mode: 'implementations', target: '${svc.fqn}')\` finds server-side impls;`,
		`     \`mode: 'callSites'\` finds client-side callers; \`mode: 'consumers'\` does both in one block.`,
	);
}

function streamSuffix(clientStreaming: boolean, serverStreaming: boolean): string {
	if (clientStreaming && serverStreaming) return " (bidi-stream)";
	if (clientStreaming) return " (client-stream)";
	if (serverStreaming) return " (server-stream)";
	return "";
}

function describeLookupFailure(target: string, index: GrpcIndex): string {
	const lines: string[] = [`No proto service, message, or enum named '${target}' in the workspace index.`];
	if (index.stats.filesScanned === 0) {
		lines.push(
			`The gRPC index is empty — no .proto files found in this workspace.`,
			`If your tree expects .proto files to live under specific subtrees, drop a \`.omp/scope.yaml\` at the workspace root with \`indexedRoots:\` pointing at them.`,
		);
	} else {
		lines.push(
			`Scanned ${index.stats.filesScanned} .proto file(s); ${index.stats.services} service(s) + ${index.stats.messages} message(s) + ${index.stats.enums} enum(s) indexed.`,
			`If the target lives under a different package, pass the fully-qualified name ('pkg.sub.ServiceName').`,
		);
	}
	return lines.join("\n");
}

function describeAmbiguous(matches: ReadonlyArray<ProtoLookup>): string {
	const lines: string[] = [`Ambiguous gRPC name — ${matches.length} matching declaration(s) across packages:`];
	for (const m of matches) {
		const filePath = m.file.path ?? "?";
		const decl = m.decl as ProtoService | ProtoMessageForward | ProtoEnumForward;
		const kind = decl.kind === "service" ? "service" : decl.kind === "message-forward" ? "message" : "enum";
		lines.push(`  - ${decl.fqn}  (${kind}, ${filePath}:${decl.line})`);
	}
	lines.push(`Re-query with the fully-qualified name to disambiguate.`);
	return lines.join("\n");
}
