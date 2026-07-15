/**
 * Shared types for the Maven coordinate bridge.
 *
 * Bridges the two coordinate systems Quest's AOSP-with-Gradle build
 * straddles: `gradle_libs.<name>` (Soong-side, declared in `Android.bp`)
 * and Maven `group:artifact:version` triplets (Gradle-side, declared in
 * `build.gradle*` `dependencies { ... }` blocks). This module defines the
 * data model + composer; query consumers live in `lookups.ts`.
 */

/** Maven group:artifact:version triplet. Version may be omitted when unresolved. */
export interface MavenCoord {
	group: string;
	artifact: string;
	version: string | null;
}

/** A coordinate as declared in a Gradle `dependencies { ... }` block. */
export interface DeclaredDependency {
	coord: MavenCoord;
	/**
	 * Configuration name: `implementation`, `api`, `compileOnly`,
	 * `runtimeOnly`, `testImplementation`, `androidTestImplementation`,
	 * `kapt`, `ksp`, `annotationProcessor`, etc.
	 */
	configuration: string;
	/** `build.gradle*` file containing the declaration. */
	file: string;
	/** 1-based line of the declaration in `file`. */
	line: number;
}

/**
 * Map: bp module name (`gradle_android_app` or `gradle_android_library`) →
 * declared deps from its neighbouring `build.gradle*`.
 */
export type DeclaredDepsByModule = Map<string, DeclaredDependency[]>;

/**
 * Map: bp module name (`gradle_android_library`) → the emitted Maven
 * GAV it produces. Resolved via the bp body's gradle_maven_coord-shaped
 * field when present; otherwise a best-effort fallback (see
 * `bp-coord-extractor.ts`).
 */
export type ProducedCoordIndex = Map<string, MavenCoord>;

/** The combined Maven bridge result. */
export interface MavenBridge {
	/** name → declared coords, keyed by bp module name. */
	declared: DeclaredDepsByModule;
	/** name → emitted GAV, keyed by bp module name. */
	produced: ProducedCoordIndex;
	diagnostics: MavenDiagnostic[];
}

export interface MavenDiagnostic {
	severity: "warn" | "error";
	file: string;
	line: number;
	message: string;
}
