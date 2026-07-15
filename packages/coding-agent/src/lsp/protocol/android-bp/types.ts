/**
 * Shared types for the Android.bp / Android.mk module index family.
 *
 * `ModuleEntry.nodeKind` distinguishes Soong, Gradle-plugin Soong, and
 * Make modules. It is populated when the indexer materializes
 * each entry; downstream build-graph queries trust the value without
 * recomputing.
 */

export interface BpFile {
	path?: string;
	modules: BpModule[];
	diagnostics: BpDiagnostic[];
}

export interface BpModule {
	/** Soong module type (`cc_library_static`, `gradle_android_app`, …). */
	type: string;
	/** From `name: "..."` — empty when missing. */
	name: string;
	/** 1-based line of the module-type token. */
	line: number;
	/** 1-based column of the module-type token. */
	col: number;
}

export interface BpDiagnostic {
	severity: "error" | "warning";
	message: string;
	line: number;
	col: number;
}

export interface BpParseResult {
	ok: boolean;
	file: BpFile;
}

export interface MkFile {
	path?: string;
	modules: MkModule[];
}

export interface MkModule {
	/** From `LOCAL_MODULE := <name>` (last assignment wins before BUILD_*). */
	name: string;
	/** Build target type — `SHARED_LIBRARY`, `EXECUTABLE`, … */
	buildType: string;
	/** 1-based line of the LOCAL_MODULE assignment. */
	line: number;
	/** 1-based column. */
	col: number;
}

/** Module classification discriminator. */
export type ModuleNodeKind = "soong" | "soong-gradle-app" | "soong-gradle-library" | "make";

export interface ModuleEntry {
	name: string;
	/** Soong type (for bp) or BUILD_<TYPE> stem (for mk). */
	type: string;
	/** Workspace-relative path with forward slashes. */
	file: string;
	/** 1-based line of the module declaration. */
	line: number;
	/** 1-based column. */
	col: number;
	/** Source format that declared this module. */
	source: "bp" | "mk";
	/** Build-graph node discriminator. */
	nodeKind: ModuleNodeKind;
}

export interface ModuleIndexDiagnostic {
	severity: "error" | "warning";
	file: string;
	message: string;
}

export interface ModuleIndex {
	/** name → first declaration. */
	byName: Map<string, ModuleEntry>;
	/** name → all declarations when the same name appears in multiple files. */
	duplicates: Map<string, ModuleEntry[]>;
	/** All entries in scan order (file alphabetical, line ascending). */
	entries: ModuleEntry[];
	diagnostics: ModuleIndexDiagnostic[];
	stats: {
		bpFiles: number;
		mkFiles: number;
		modules: number;
		durationMs: number;
		rootsSkipped: number;
	};
}

/** Map a Soong type + source to its build-graph node discriminator. */
export function moduleNodeKind(source: "bp" | "mk", type: string): ModuleNodeKind {
	if (source === "mk") return "make";
	if (type === "gradle_android_app") return "soong-gradle-app";
	if (type === "gradle_android_library") return "soong-gradle-library";
	return "soong";
}
