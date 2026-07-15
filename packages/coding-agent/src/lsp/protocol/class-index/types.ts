/**
 * Shared types for the Java + Kotlin class-FQN index family.
 *
 * The class index lets cross-tree navigation between gradle apps (e.g.
 * `vendor/quest/quest-apps/<app>/`) and the AOSP framework resolve a
 * fully-qualified class name to a source file. jdtls / kotlin-lsp
 * resolve imports against compiled jars in the gradle case, so a call
 * to `CameraManager.openCamera` lands on a binary jar with no source
 * — this index is the source-side fallback.
 */

export type DeclKind =
	| "class"
	| "interface"
	| "object"
	| "enum"
	| "record"
	| "annotation"
	| "data-class"
	| "sealed-class"
	| "value-class"
	| "inline-class"
	| "enum-class"
	| "annotation-class";

export interface ClassDecl {
	kind: DeclKind;
	name: string;
	/** 1-based line of the declaration keyword (`class` / `interface` / …). */
	line: number;
	/** 1-based column of the declaration keyword. */
	col: number;
}

export interface ParsedClassFile {
	/** Empty when no `package` declaration appears (default-package files). */
	packageName: string;
	/** Detected language for the source. Drives extraction; surfaced for indexer tagging. */
	language: "java" | "kotlin";
	decls: ClassDecl[];
}

export interface ClassIndexEntry {
	/** Fully-qualified class name (`<package>.<ClassName>`). */
	fqn: string;
	/** Just the simple class name (`CameraManager`). */
	simpleName: string;
	/** Parsed `package` from the source file (may be empty for default-package files). */
	packageName: string;
	/** Workspace-relative path with forward slashes. */
	file: string;
	/** Which indexed root this hit came from. Lets cross-tree callers distinguish trees. */
	rootLabel: string;
	kind: DeclKind;
	language: "java" | "kotlin";
	/** 1-based line of the keyword token. */
	line: number;
	/** 1-based col of the keyword token. */
	col: number;
}

export interface ClassIndexDiagnostic {
	severity: "warning" | "error";
	file: string;
	message: string;
}

export interface ClassIndex {
	/** FQN → entries (multiple when the same FQN is declared in more than one root). */
	byFqn: Map<string, ClassIndexEntry[]>;
	/** Simple name → entries (same fanout shape; lets callers fall back when only the short name is known). */
	bySimpleName: Map<string, ClassIndexEntry[]>;
	/** All entries in scan order (file alphabetical, line ascending). */
	entries: ClassIndexEntry[];
	diagnostics: ClassIndexDiagnostic[];
	stats: {
		filesScanned: number;
		typesIndexed: number;
		durationMs: number;
		rootsSkipped: number;
	};
}

export interface ClassIndexerConfig {
	workspaceRoot: string;
	/** Workspace-relative roots to walk. Each becomes a `rootLabel` on entries. `null` = whole workspace. */
	indexedRoots: string[] | null;
	skipRoots: string[] | null;
}

export type ClassLookupResult =
	| { kind: "unique"; entry: ClassIndexEntry }
	| { kind: "multipleRoots"; entries: ClassIndexEntry[] }
	| { kind: "ambiguousShortName"; entries: ClassIndexEntry[] }
	| { kind: "notFound" };
