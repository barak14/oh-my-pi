/**
 * Shared types for the services index family (init.rc + vintf manifest +
 * Binder registration sites).
 *
 * Single home for the cross-module discriminated unions and the
 * `ServiceInfo` join shape so the parsers, indexer, and resolver share one
 * vocabulary.
 */

import type { ModuleEntry } from "../android-bp/types";

// ---------- init-rc-parser ---------------------------------------------------

export interface ServiceDefinition {
	name: string;
	/** Absolute on-device path to the binary (`/system/bin/surfaceflinger`). */
	binary: string;
	/** Trailing arguments after the binary, raw tokens. Empty if none. */
	args: string[];
	/** 1-based line where the `service ...` opener appears. */
	line: number;
	/** Service classes from `class <a> <b> …` lines. Empty when absent. */
	classes: string[];
	/** `user <name>` body field, when present. */
	user?: string;
	/** `group <a> <b> …` tokens, including the primary group. */
	groups: string[];
	/** `capabilities <CAP_FOO> …` tokens. Empty when absent. */
	capabilities: string[];
	/** Raw options we didn't slot into a typed field — keyed by directive. */
	rawOptions: Map<string, string[]>;
}

export interface ParseDiagnostic {
	severity: "warning" | "error";
	file: string;
	line: number;
	message: string;
}

export interface InitRcParseResult {
	services: ServiceDefinition[];
	diagnostics: ParseDiagnostic[];
}

// ---------- vintf-parser -----------------------------------------------------

export interface HalInterface {
	name: string;
	instances: string[];
}

interface HalDeclarationCommon {
	/** FQN — e.g. `android.hardware.graphics.composer`. Required. */
	name: string;
	/** Major.minor version string, e.g. `2.4`. Optional. */
	version?: string;
	/** Nested `<interface>` blocks, each with one or more `<instance>` entries. */
	interfaces: HalInterface[];
	/** 1-based line where the opening `<hal …>` tag appears. */
	line: number;
}

export interface HidlHalDeclaration extends HalDeclarationCommon {
	format: "hidl";
	/** `hwbinder`, `passthrough`. */
	transport?: string;
}

export interface AidlHalDeclaration extends HalDeclarationCommon {
	format: "aidl";
	/** AIDL HALs use binder transport implicitly; declared transport is rare. */
	transport?: string;
}

export interface NativeHalDeclaration extends HalDeclarationCommon {
	format: "native";
	/** Native HALs have no Binder transport. */
	transport?: undefined;
}

export type HalDeclaration = HidlHalDeclaration | AidlHalDeclaration | NativeHalDeclaration;

export interface VintfParseResult {
	hals: HalDeclaration[];
	/** `framework` | `device` | `compatibility-matrix` (latter rare in our scan). */
	manifestType?: string;
	diagnostics: ParseDiagnostic[];
}

// ---------- registration-finder ---------------------------------------------

export type RegistrationKind =
	| "addService.literal"
	| "addService.method"
	| "addService.constant"
	| "BinderService.publish"
	| "registerAsService";

export interface RegistrationSite {
	kind: RegistrationKind;
	/**
	 * Service name when we could resolve it directly (literal). For
	 * `addService.method` / `addService.constant` / `BinderService.publish`
	 * this is `null` and `expression` carries the raw source text so the
	 * caller can drill in.
	 */
	name: string | null;
	/**
	 * Raw source expression that produced the name. For literals this is
	 * the literal text (e.g. `"media.player"`). For method/constant calls
	 * this is `Class::getServiceName()` or `Class::SERVICE_NAME`. For
	 * `BinderService<X>::publish()` this is the template parameter `X`.
	 */
	expression: string;
	/** 1-based line / 1-based column of the matched call. */
	line: number;
	col: number;
	/** Whole matched call text — useful for `find_service` output formatting. */
	raw: string;
}

export interface RegistrationFinderResult {
	sites: RegistrationSite[];
}

// ---------- indexer ----------------------------------------------------------

export interface ServiceDefinitionEntry extends ServiceDefinition {
	/** Workspace-relative path of the rc file the service was declared in. */
	file: string;
}

export type HalDeclarationEntry = HalDeclaration & {
	/** Workspace-relative path of the manifest the HAL was declared in. */
	file: string;
	/** `framework` | `device` | other. From the enclosing `<manifest>` `type=` attr. */
	manifestType?: string;
};

export interface ServicesDiagnostic {
	severity: "warning" | "error";
	file: string;
	message: string;
}

export interface ServiceIndex {
	/** Service name → declarations (multi-arch trees can repeat the same name). */
	services: Map<string, ServiceDefinitionEntry[]>;
	/** HAL FQN → declarations. */
	hals: Map<string, HalDeclarationEntry[]>;
	/** Workspace-relative paths of all rc files we ingested. */
	rcFiles: string[];
	/** Workspace-relative paths of all vintf manifest files we ingested. */
	manifestFiles: string[];
	diagnostics: ServicesDiagnostic[];
	stats: {
		rcFiles: number;
		manifestFiles: number;
		services: number;
		hals: number;
		durationMs: number;
		rootsSkipped: number;
	};
}

// ---------- resolver --------------------------------------------------------

export interface ServiceRegistrationHit extends RegistrationSite {
	/** Workspace-relative path of the .cpp file that holds the registration. */
	file: string;
	/**
	 * `bp-module` when the scan reached the file because we matched the
	 * service binary against an Android.bp module; `manual` when the caller
	 * supplied an explicit hint dir.
	 */
	via: "bp-module" | "manual";
	/** The bp module that produced the binary, when known. */
	bpModule?: ModuleEntry;
}

export interface ServiceInfo {
	name: string;
	definitions: ServiceDefinitionEntry[];
	registrations: ServiceRegistrationHit[];
	hals: HalDeclarationEntry[];
	/**
	 * Notes the resolver wants to surface to the caller — e.g. "no rc match",
	 * "no bp module owns the binary", "registration scan exceeded budget".
	 */
	notes: string[];
}

export interface ResolverOptions {
	/** Workspace root the resolver scans against. */
	cwd: string;
	/**
	 * Optional explicit directories (relative to workspaceRoot) to scan for
	 * C++ registration sites. When omitted, the resolver derives the dir(s)
	 * from the bp module that builds the service binary.
	 */
	scanDirs?: string[];
	/**
	 * Maximum number of `.cpp` / `.cc` files to scan per call. Defaults to 64
	 * — enough for any single binary's source dir, prevents accidental
	 * full-tree scans when the heuristic widens.
	 */
	fileBudget?: number;
	signal?: AbortSignal;
}
