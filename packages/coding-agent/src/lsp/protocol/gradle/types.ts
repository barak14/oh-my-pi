/**
 * Shared types for the Gradle source-resolver layer.
 *
 * The resolver maps a source path → enclosing Gradle module → bp consumer
 * modules. Gradle DSL handling is deliberately limited to a regex
 * pass over `include(":foo:bar")` plus a defensive scan for
 * `project(":foo").projectDir = file("...")` overrides; full Gradle DSL
 * evaluation is out of scope.
 */

/** A Gradle module discovered via settings.gradle include() or directory walk. */
export interface GradleModule {
	/** Colon-prefixed Gradle path, e.g. ":app", ":lib:shared". Empty string for root. */
	name: string;
	/** Absolute path to the module's project dir (the directory containing build.gradle*). */
	projectDir: string;
	/** The build.gradle* file inside projectDir, when present. */
	buildFile: string | null;
	/** Whether the name was declared via include() (true) or fallback to dir name (false). */
	declared: boolean;
}

/** Result of resolving a source path to its enclosing Gradle module. */
export interface GradleSourceResolution {
	sourcePath: string;
	module: GradleModule | null;
	/** When module is non-null, the bp consumer modules whose `srcs:` glob includes the sourcePath. */
	bpConsumers: string[];
	diagnostics: GradleDiagnostic[];
}

export interface GradleDiagnostic {
	severity: "warn" | "error";
	file: string;
	line: number;
	message: string;
}

/** Workspace-level Gradle index. */
export interface GradleIndex {
	/** Gradle settings root (the directory containing settings.gradle* this index was built from). May be null when no settings file exists. */
	settingsRoot: string | null;
	/** Map: gradle module name (e.g. ":app") → GradleModule descriptor. */
	modules: Map<string, GradleModule>;
	diagnostics: GradleDiagnostic[];
}
