/**
 * AIDL stub / proxy name generator.
 *
 * Given a parsed AIDL interface, produce the set of fully-qualified class names
 * the AIDL compiler would generate across target languages. The resolver feeds
 * these into jdtls / clangd workspace-symbol queries to find implementations
 * and call sites on the other side of the binder.
 *
 * Heuristics:
 *   - Java: keeps the leading `I` on the interface, appends `.Stub` / `.Stub.Proxy`.
 *   - C++ (libbinder + NDK): drops the leading `I`, replaces with `Bn`/`Bp`.
 *     If the interface name doesn't start with `I`, prepend `Bn` / `Bp` instead.
 *   - NDK adds an outer `aidl::` namespace in front of the package path.
 *
 * v0.1 skips Rust.
 */

import type { AidlInterface } from "./parser";

export type StubLanguage = "java" | "cpp" | "cpp-ndk";

export type StubKind = "Stub" | "Proxy" | "Bn" | "Bp" | "BnNdk" | "BpNdk";

export interface StubName {
	fqn: string;
	language: StubLanguage;
	kind: StubKind;
	/** Role on the binder edge — server-side impl, client-side proxy. */
	role: "server" | "client";
}

export function stubNamesFor(iface: AidlInterface): StubName[] {
	const { fqn, name } = iface;
	const pkg = fqn.includes(".") ? fqn.slice(0, fqn.lastIndexOf(".")) : "";
	const cppBase = name.startsWith("I") ? name.slice(1) : name;

	const cppNs = pkg ? pkg.replace(/\./g, "::") : "";
	const nsPrefix = cppNs ? `${cppNs}::` : "";
	const ndkPrefix = `aidl::${nsPrefix}`;

	return [
		{ fqn: `${fqn}.Stub`, language: "java", kind: "Stub", role: "server" },
		{ fqn: `${fqn}.Stub.Proxy`, language: "java", kind: "Proxy", role: "client" },
		{ fqn: `${nsPrefix}Bn${cppBase}`, language: "cpp", kind: "Bn", role: "server" },
		{ fqn: `${nsPrefix}Bp${cppBase}`, language: "cpp", kind: "Bp", role: "client" },
		{ fqn: `${ndkPrefix}Bn${cppBase}`, language: "cpp-ndk", kind: "BnNdk", role: "server" },
		{ fqn: `${ndkPrefix}Bp${cppBase}`, language: "cpp-ndk", kind: "BpNdk", role: "client" },
	];
}

/**
 * Short class-name variants for resolver fallback — searches by short name
 * when the fully-qualified form yields no hits (older libbinder codegen
 * sometimes emits into a flat namespace).
 */
export function shortStubNamesFor(iface: AidlInterface): string[] {
	const cppBase = iface.name.startsWith("I") ? iface.name.slice(1) : iface.name;
	return [`${iface.name}.Stub`, `${iface.name}.Stub.Proxy`, `Bn${cppBase}`, `Bp${cppBase}`];
}
