/**
 * gRPC stub name generator.
 *
 * Given a parsed proto service, produce the fully-qualified class names that
 * the protoc gRPC plugins emit across target languages. The resolver feeds
 * these into jdtls / kotlin-lsp / clangd / tsserver workspace-symbol queries
 * to find server impls and client invocations on the other side of the wire.
 *
 * Heuristics by language:
 *   - Java (protoc-gen-grpc-java): `<pkg>.<Service>Grpc.<Service>ImplBase` (server),
 *     `<Service>Stub` / `<Service>BlockingStub` / `<Service>FutureStub` (client).
 *   - Kotlin (grpc-kotlin): `<pkg>.<Service>GrpcKt.<Service>CoroutineImplBase` (server),
 *     `<Service>CoroutineStub` (client).
 *   - C++ (protoc-gen-grpc-cpp): `<ns>::<Service>::Service` (server),
 *     `<ns>::<Service>::Stub` (client). `<ns>` mirrors the proto package with
 *     `.` → `::`.
 *   - TypeScript: `<Service>Server` interface, `<Service>ServiceImplementation`,
 *     and `<Service>Client` class.
 */

import type { ProtoService } from "./parser";

export type StubLanguage = "java" | "kotlin" | "cpp" | "ts";

export type StubKind =
	| "JavaImplBase"
	| "JavaAsyncStub"
	| "JavaBlockingStub"
	| "JavaFutureStub"
	| "KotlinCoroutineImplBase"
	| "KotlinCoroutineStub"
	| "CppService"
	| "CppStub"
	| "TsServerInterface"
	| "TsServiceImplementation"
	| "TsClient";

export interface StubName {
	/** Fully-qualified class name as the language's LSP would index it. */
	fqn: string;
	/** Source language tag — `'ts'` here is mapped to `"typescript"` languageId at the resolver call site. */
	language: StubLanguage;
	/** Discriminator identifying which protoc emit we expect. */
	kind: StubKind;
	/** Role on the gRPC edge — server-side impl, client-side stub. */
	role: "server" | "client";
}

/** Generate the 11-stub catalog (4 java / 2 kotlin / 2 cpp / 3 ts) for `svc`. */
export function stubNamesFor(svc: ProtoService): StubName[] {
	const { fqn, name } = svc;
	const pkg = fqn.includes(".") ? fqn.slice(0, fqn.lastIndexOf(".")) : "";
	const javaPrefix = pkg ? `${pkg}.` : "";
	const cppNs = pkg ? pkg.replace(/\./g, "::") : "";
	const cppPrefix = cppNs ? `${cppNs}::` : "";

	return [
		// Java — jdtls (protoc-gen-grpc-java)
		{
			fqn: `${javaPrefix}${name}Grpc.${name}ImplBase`,
			language: "java",
			kind: "JavaImplBase",
			role: "server",
		},
		{
			fqn: `${javaPrefix}${name}Grpc.${name}Stub`,
			language: "java",
			kind: "JavaAsyncStub",
			role: "client",
		},
		{
			fqn: `${javaPrefix}${name}Grpc.${name}BlockingStub`,
			language: "java",
			kind: "JavaBlockingStub",
			role: "client",
		},
		{
			fqn: `${javaPrefix}${name}Grpc.${name}FutureStub`,
			language: "java",
			kind: "JavaFutureStub",
			role: "client",
		},
		// Kotlin — kotlin-lsp (grpc-kotlin coroutine bindings)
		{
			fqn: `${javaPrefix}${name}GrpcKt.${name}CoroutineImplBase`,
			language: "kotlin",
			kind: "KotlinCoroutineImplBase",
			role: "server",
		},
		{
			fqn: `${javaPrefix}${name}GrpcKt.${name}CoroutineStub`,
			language: "kotlin",
			kind: "KotlinCoroutineStub",
			role: "client",
		},
		// C++ — clangd (protoc-gen-grpc-cpp)
		{
			fqn: `${cppPrefix}${name}::Service`,
			language: "cpp",
			kind: "CppService",
			role: "server",
		},
		{
			fqn: `${cppPrefix}${name}::Stub`,
			language: "cpp",
			kind: "CppStub",
			role: "client",
		},
		// TypeScript — tsserver (multiple shapes; emit the common forms)
		{
			fqn: `${name}Server`,
			language: "ts",
			kind: "TsServerInterface",
			role: "server",
		},
		{
			fqn: `${name}ServiceImplementation`,
			language: "ts",
			kind: "TsServiceImplementation",
			role: "server",
		},
		{
			fqn: `${name}Client`,
			language: "ts",
			kind: "TsClient",
			role: "client",
		},
	];
}

/**
 * Short class-name variants for resolver fallback — when the fully-qualified
 * form yields no hits, fall back to short names (workspace-symbol indices
 * sometimes miss nested classes by FQN).
 */
export function shortStubNamesFor(svc: ProtoService): string[] {
	const { name } = svc;
	return [
		`${name}ImplBase`,
		`${name}Stub`,
		`${name}BlockingStub`,
		`${name}FutureStub`,
		`${name}CoroutineImplBase`,
		`${name}CoroutineStub`,
		// C++ nested class short names — clangd often indexes the leaf only.
		`${name}::Service`,
		`${name}::Stub`,
		`${name}Server`,
		`${name}ServiceImplementation`,
		`${name}Client`,
	];
}
