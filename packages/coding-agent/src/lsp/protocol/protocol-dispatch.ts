/**
 * Dispatch entry-point for `lsp` action `protocol`.
 *
 * `protocol(name, mode, target)` routes into a per-protocol family
 * registry. Each entry declares its supported modes and a thin
 * dispatcher that fans into the per-mode runner. JNI / HIDL keep
 * their existing two-mode shape; gRPC adds four modes (declaration /
 * implementations / callSites / consumers).
 *
 * Returns plain text with A6 grounded-direction signal trailers appended
 * by {@link buildProtocolTrailer} at the dispatch level.
 */

import { exhaustiveAll, formatSignalTrailer, provenanceIndex, provenanceLsp } from "../signals";

import { runAidlCallSites } from "./aidl/call-sites";
import { runAidlDeclaration } from "./aidl/declaration";
import { runAidlImplementations } from "./aidl/implementations";
import { runGrpcCallSites } from "./grpc/call-sites";
import { runGrpcConsumers } from "./grpc/consumers";
import { runGrpcDeclaration } from "./grpc/declaration";
import { runGrpcImplementations } from "./grpc/implementations";
import { runHidlDeclaration } from "./hidl/declaration";
import { runHidlImplementations } from "./hidl/implementations";
import { runJniDeclaration } from "./jni/declaration";
import { runJniImplementations } from "./jni/implementations";
import { getUnityIndex } from "./unity/index-cache";
import { runUnityScript } from "./unity/script";
import { runUnityUsages } from "./unity/usages";

export interface ProtocolRunInput {
	name: string;
	mode: string;
	target: string;
	/** RPC method name (action=protocol name=grpc mode=callSites|consumers). */
	method?: string;
	/** Optional method-list filter for action=protocol name=grpc mode=consumers. */
	methods?: string[];
}

export interface ProtocolRunContext {
	cwd: string;
	signal?: AbortSignal;
}

export interface ProtocolRunResult {
	output: string;
	success: boolean;
}

interface FamilyEntry {
	modes: ReadonlyArray<string>;
	run: (input: ProtocolRunInput, ctx: ProtocolRunContext) => Promise<ProtocolRunResult>;
}

const PROTOCOLS: Readonly<Record<string, FamilyEntry>> = {
	jni: {
		modes: ["declaration", "implementations"] as const,
		run: runJni,
	},
	hidl: {
		modes: ["declaration", "implementations"] as const,
		run: runHidl,
	},
	grpc: {
		modes: ["declaration", "implementations", "callSites", "consumers"] as const,
		run: runGrpc,
	},
	aidl: {
		modes: ["declaration", "implementations", "callSites"] as const,
		run: runAidl,
	},
	unity: {
		modes: ["script", "usages"] as const,
		run: runUnity,
	},
};

const KNOWN_PROTOCOLS: ReadonlyArray<string> = Object.keys(PROTOCOLS);

export async function runProtocol(input: ProtocolRunInput, ctx: ProtocolRunContext): Promise<ProtocolRunResult> {
	if (!input.name) {
		return {
			output: `protocol: 'name' is required (one of: ${KNOWN_PROTOCOLS.join(", ")}).`,
			success: false,
		};
	}
	if (!input.mode) {
		return { output: `protocol: 'mode' is required for ${input.name}.`, success: false };
	}
	if (!input.target) {
		return { output: `protocol: 'target' is required for ${input.name}.`, success: false };
	}

	const family = PROTOCOLS[input.name];
	if (!family) {
		return {
			output: `protocol: unknown name '${input.name}' (one of: ${KNOWN_PROTOCOLS.join(", ")}).`,
			success: false,
		};
	}
	if (!family.modes.includes(input.mode)) {
		return {
			output: `protocol ${input.name}: unknown mode '${input.mode}' (one of: ${family.modes.join(", ")}).`,
			success: false,
		};
	}

	const result = await family.run(input, ctx);
	if (!result.success) return result;
	// A6 — append grounded-direction signals to every successful protocol result.
	return { ...result, output: result.output + buildProtocolTrailer(input) };
}

async function runJni(input: ProtocolRunInput, ctx: ProtocolRunContext): Promise<ProtocolRunResult> {
	if (input.mode === "declaration") {
		// JNI declaration is pure name-mangling — no LSP.
		return { output: runJniDeclaration({ target: input.target }), success: true };
	}
	// implementations
	const output = await runJniImplementations({ target: input.target }, { cwd: ctx.cwd, signal: ctx.signal });
	return { output, success: true };
}

async function runHidl(input: ProtocolRunInput, ctx: ProtocolRunContext): Promise<ProtocolRunResult> {
	if (input.mode === "declaration") {
		const output = await runHidlDeclaration({ target: input.target }, { cwd: ctx.cwd, signal: ctx.signal });
		return { output, success: true };
	}
	// implementations
	const output = await runHidlImplementations({ target: input.target }, { cwd: ctx.cwd, signal: ctx.signal });
	return { output, success: true };
}

async function runGrpc(input: ProtocolRunInput, ctx: ProtocolRunContext): Promise<ProtocolRunResult> {
	const baseCtx = { cwd: ctx.cwd, signal: ctx.signal };
	if (input.mode === "declaration") {
		const output = await runGrpcDeclaration({ target: input.target }, baseCtx);
		return { output, success: true };
	}
	if (input.mode === "implementations") {
		const output = await runGrpcImplementations({ target: input.target }, baseCtx);
		return { output, success: true };
	}
	if (input.mode === "callSites") {
		const output = await runGrpcCallSites({ target: input.target, method: input.method ?? "" }, baseCtx);
		return { output, success: true };
	}
	// consumers
	const output = await runGrpcConsumers({ target: input.target, methods: input.methods }, baseCtx);
	return { output, success: true };
}

async function runAidl(input: ProtocolRunInput, ctx: ProtocolRunContext): Promise<ProtocolRunResult> {
	const baseCtx = { cwd: ctx.cwd, signal: ctx.signal };
	if (input.mode === "declaration") {
		const output = await runAidlDeclaration({ target: input.target }, baseCtx);
		return { output, success: true };
	}
	if (input.mode === "implementations") {
		const output = await runAidlImplementations({ target: input.target, method: input.method }, baseCtx);
		return { output, success: true };
	}
	// callSites
	const output = await runAidlCallSites({ target: input.target, method: input.method ?? "" }, baseCtx);
	return { output, success: true };
}

async function runUnity(input: ProtocolRunInput, ctx: ProtocolRunContext): Promise<ProtocolRunResult> {
	const baseCtx = { cwd: ctx.cwd, signal: ctx.signal };
	const index = await getUnityIndex(ctx.cwd, ctx.signal);
	if (!index.isUnityWorkspace) {
		return {
			output: [
				"No Unity workspace index is available.",
				"Check failed: neither ProjectSettings/ProjectVersion.txt nor any .unity file was found in the configured scope.",
			].join("\n"),
			success: false,
		};
	}
	const output =
		input.mode === "script"
			? await runUnityScript({ target: input.target }, baseCtx, index)
			: await runUnityUsages({ target: input.target, method: input.method }, baseCtx, index);
	return { output, success: true };
}

// =============================================================================
// A6 — Signal trailer (appended to every successful protocol result)
// =============================================================================

/**
 * Build the grounded-direction signal trailer for a protocol result.
 *
 * Provenance:
 *  - Unity modes are grounded in the cached asset index; usages adds per-section
 *    LSP/index/grep signals before this family trailer.
 *  - declaration modes: the JNI case is pure name-mangling (index), all others
 *    are LSP-backed (workspace/symbol queries).
 *  - other non-declaration modes are LSP-backed.
 *
 * next_step: context-aware pointer to the most useful follow-up action.
 */
function buildProtocolTrailer(input: ProtocolRunInput): string {
	const { name, mode, target } = input;

	const isDeclaration = mode === "declaration";
	const isJni = name === "jni";

	const provenance = name === "unity" || (isDeclaration && isJni) ? provenanceIndex() : provenanceLsp();
	const exhaustiveness = exhaustiveAll();

	// Hand-authored next-step per mode:
	const nextStep =
		name === "unity"
			? mode === "script"
				? `lsp protocol(name: 'unity', mode: 'usages', target: '${target}')`
				: `lsp inspect(symbol: '${target}')`
			: isDeclaration
				? `lsp protocol(name: '${name}', mode: 'implementations', target: '${target}')`
				: mode === "callSites" || mode === "consumers"
					? `lsp call_hierarchy(symbol: '${target}', direction: 'in')`
					: `lsp inspect(symbol: '${target}')`;

	const fallThrough =
		name === "unity" || mode === "implementations" || mode === "callSites"
			? `search(pattern: '${target.replace(/'/g, "\\'")}', paths: ['./'])`
			: undefined;

	return formatSignalTrailer({ provenance, exhaustiveness, next_step: nextStep, fall_through: fallThrough });
}
