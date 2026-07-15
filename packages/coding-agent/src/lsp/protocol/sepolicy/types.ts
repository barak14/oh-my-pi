/**
 * Shared types for the AOSP sepolicy parser bundle.
 *
 * The parsers under this directory (`denial-parser`, `te-parser`,
 * `contexts-parser`, `macro-finder`) re-export their inputs/outputs, but
 * the canonical shape lives here so the index, analyzer, and dispatch can
 * import a single typed surface.
 *
 * `Indexed*` flavours wrap each parsed shape with declaration-site
 * provenance (`file`, sometimes overriding `line`). They are placed here
 * because they belong to the parsed-types family; the index only composes
 * these shapes rather than redefining them.
 */

// --------------------------------------------------------------------------
// Denial parser (denial-parser.ts)
// --------------------------------------------------------------------------

/**
 * Structured shape of a single `avc: denied|granted` log record. Pure data
 * — `denial-parser` is string-in / AST-out, no I/O.
 */
export interface Denial {
	/** Source-context tuple, raw — `u:r:domain:s0` style. */
	scontext: string;
	/** Target-context tuple, raw. */
	tcontext: string;
	/** Object class — `file`, `dir`, `binder`, `service_manager`, etc. */
	tclass: string;
	/** Permissions denied — the `{ read write }` block, expanded to an array. */
	permissions: string[];
	/** Path the denial fired on, when present (`path=` or `name=`). Unquoted. */
	path?: string;
	/** Process command, when present (`comm=`). Unquoted. */
	comm?: string;
	/** Process id, when present and parseable as an integer. */
	pid?: number;
	/** Filesystem device, when present (`dev=`). Unquoted. */
	dev?: string;
	/** Inode number, when present and parseable as an integer. */
	ino?: number;
	/**
	 * `true` when the kernel logged the denial under permissive mode (it
	 * happened but was allowed). Driven by the `permissive=1` field, with
	 * `avc: granted` as a fallback signal — granted lines only appear under
	 * permissive enforcement.
	 */
	permissive: boolean;
	/** 1-based source line where the denial appears. */
	line: number;
}

export interface DenialParseDiagnostic {
	severity: "warning" | "error";
	line: number;
	message: string;
}

export interface DenialParseResult {
	denials: Denial[];
	diagnostics: DenialParseDiagnostic[];
}

// --------------------------------------------------------------------------
// `.te` parser (te-parser.ts)
// --------------------------------------------------------------------------

export type TeRule =
	| TypeDecl
	| AttributeDecl
	| TypeAttributeAssoc
	| AllowRule
	| NeverallowRule
	| DontauditRule
	| TypeTransition
	| MacroCall;

export interface TypeDecl {
	kind: "type";
	name: string;
	/** Attributes listed inline on the `type` declaration, in source order. */
	attributes: string[];
	/** 1-based line of the statement's first token. */
	line: number;
}

export interface AttributeDecl {
	kind: "attribute";
	name: string;
	line: number;
}

export interface TypeAttributeAssoc {
	kind: "typeattribute";
	/** The type being annotated. */
	type: string;
	/** One or more attributes attached to the type. */
	attributes: string[];
	line: number;
}

/** Source/target context — bare identifier, possibly with `-`/`~`/`*` prefix. */
export type TeContext = string;

/** Object class — bare identifier or `{ a b c }` brace list. */
export type TeClass = string | string[];

/**
 * Permission set — a single name, a brace list, `*` (all), or a
 * complement (`~perm` / `~{ a b }`).
 */
export type TePermissionSet =
	| { kind: "all" }
	| { kind: "list"; permissions: string[] }
	| { kind: "complement"; permissions: string[] };

interface AvRuleBase {
	scontext: TeContext;
	tcontext: TeContext;
	tclass: TeClass;
	permissions: TePermissionSet;
	line: number;
}

export interface AllowRule extends AvRuleBase {
	kind: "allow";
}

export interface NeverallowRule extends AvRuleBase {
	kind: "neverallow";
}

export interface DontauditRule extends AvRuleBase {
	kind: "dontaudit";
}

export interface TypeTransition {
	kind: "type_transition";
	scontext: TeContext;
	tcontext: TeContext;
	tclass: TeClass;
	newType: string;
	/** Filename transition: the optional `"name"` literal at the end. */
	filename?: string;
	line: number;
}

export interface MacroCall {
	kind: "macro_call";
	name: string;
	/** Raw arg tokens, comma-separated source slices, trimmed. */
	args: string[];
	line: number;
}

export interface TeParseDiagnostic {
	severity: "warning" | "error";
	line: number;
	message: string;
}

export interface TeParseResult {
	rules: TeRule[];
	diagnostics: TeParseDiagnostic[];
}

// --------------------------------------------------------------------------
// `*_contexts` parsers (contexts-parser.ts)
// --------------------------------------------------------------------------

/** Parsed AOSP context string. `u:object_r:<type>:s0[:c0,c1...]`. */
export interface SecurityContext {
	user: string;
	role: string;
	type: string;
	/** MLS level + categories, verbatim (`s0`, `s0:c0,c1`, etc.). */
	level: string;
}

export interface ContextParseDiagnostic {
	severity: "warning" | "error";
	line: number;
	message: string;
}

export type FileContextFileType = "file" | "dir" | "char" | "symlink" | "pipe" | "sock" | "block";

export interface FileContextEntry {
	/** Raw path-regex pattern as written. AOSP semantics: implicitly anchored. */
	pathRegex: string;
	/** Optional file-type flag from `-f|-d|-c|-l|-p|-s|-b`. Undefined = any. */
	fileType?: FileContextFileType;
	context: SecurityContext;
	/** 1-based line number in the source file. */
	line: number;
}

export interface ServiceContextEntry {
	serviceName: string;
	context: SecurityContext;
	line: number;
}

export interface PropertyContextEntry {
	propertyPrefix: string;
	context: SecurityContext;
	/** Match modifier (`exact`, `prefix`, `string`, …). Captured verbatim. */
	matchType?: string;
	matchArgs: string[];
	line: number;
}

export interface GenfsContextEntry {
	fsType: string;
	pathPrefix: string;
	context: SecurityContext;
	line: number;
}

export interface FileContextsParseResult {
	entries: FileContextEntry[];
	diagnostics: ContextParseDiagnostic[];
}
export interface ServiceContextsParseResult {
	entries: ServiceContextEntry[];
	diagnostics: ContextParseDiagnostic[];
}
export interface PropertyContextsParseResult {
	entries: PropertyContextEntry[];
	diagnostics: ContextParseDiagnostic[];
}
export interface GenfsContextsParseResult {
	entries: GenfsContextEntry[];
	diagnostics: ContextParseDiagnostic[];
}

// --------------------------------------------------------------------------
// `te_macros` macro-finder (macro-finder.ts)
// --------------------------------------------------------------------------

export interface MacroPermissionShape {
	tclass: string;
	permissions: string[];
}

export interface MacroDefinition {
	name: string;
	body: string;
	/** 1-based line of the `define(` opener. */
	line: number;
	permissionShape: MacroPermissionShape[];
}

export interface MacroFinderDiagnostic {
	severity: "warning" | "error";
	line: number;
	message: string;
}

export interface MacroFinderResult {
	macros: MacroDefinition[];
	diagnostics: MacroFinderDiagnostic[];
}

// --------------------------------------------------------------------------
// Indexed flavours.
//
// Defined here so that the index and analyzer can import a single typed
// surface. Each `Indexed*` shape is its parsed
// counterpart plus the declaration-site `file` (workspace-relative,
// forward-slash normalised).
// --------------------------------------------------------------------------

/** Per-file diagnostic — every parser warning normalised into this shape. */
export interface IndexDiagnostic {
	severity: "warning" | "error";
	/** Workspace-relative path (forward-slash normalised). */
	file: string;
	/** 1-based line in the source file. `0` when no line is associated. */
	line: number;
	message: string;
}

export interface IndexedTypeDecl extends TypeDecl {
	file: string;
}

export interface IndexedAttributeDecl extends AttributeDecl {
	file: string;
}

interface IndexedRuleBase {
	/** Workspace-relative path of the .te file the rule was declared in. */
	file: string;
}

export interface IndexedAllowRule extends AllowRule, IndexedRuleBase {}
export interface IndexedNeverallowRule extends NeverallowRule, IndexedRuleBase {}
export interface IndexedDontauditRule extends DontauditRule, IndexedRuleBase {}

export interface IndexedFileContextEntry extends FileContextEntry {
	file: string;
}

export interface IndexedServiceContextEntry extends ServiceContextEntry {
	file: string;
}

export interface IndexedPropertyContextEntry extends PropertyContextEntry {
	file: string;
}

export interface IndexedGenfsContextEntry extends GenfsContextEntry {
	file: string;
}

export interface IndexedMacroDefinition extends MacroDefinition {
	file: string;
}

// --------------------------------------------------------------------------
// Composed `SepolicyIndex` + indexer config (built by `index.ts`).
// --------------------------------------------------------------------------

export interface SepolicyIndexerConfig {
	workspaceRoot: string;
	indexedRoots: string[];
	skipRoots: string[];
	touchPoints: string[];
}

export interface SepolicyIndexStats {
	/** Number of `.te` files ingested (excludes macro files). */
	teFiles: number;
	/** Cumulative non-empty/non-comment lines in `file_contexts` files. */
	fileContextsLines: number;
	serviceContextsLines: number;
	propertyContextsLines: number;
	genfsContextsLines: number;
	/** Total `define()` macros found across all `te_macros*` files. */
	macroDefinitions: number;
	/** Wall-clock duration of the walk + parse phase. */
	durationMs: number;
}

/**
 * Cross-tree sepolicy index built from all `.te`, `te_macros*`, and
 * `*_contexts` files under the configured roots. Composed by
 * `buildSepolicyIndex` from the parsers.
 */
export interface SepolicyIndex {
	/**
	 * `${scontext}::${tcontext}::${tclassJoined}` → matching `allow`
	 * rules across the tree. Brace-list tclasses are joined with `,` in
	 * source order. Multiple rules with identical key are preserved.
	 */
	allowsByContext: Map<string, IndexedAllowRule[]>;
	neverallowsByContext: Map<string, IndexedNeverallowRule[]>;
	dontauditsByContext: Map<string, IndexedDontauditRule[]>;
	/**
	 * `${tcontext}::${tclassJoined}` → allow rules. Drives the analyzer's
	 * "similar existing rules" facet.
	 */
	allowsByTcontextClass: Map<string, IndexedAllowRule[]>;

	/** Type name → first-declaration-wins entry. Duplicates diagnosed. */
	typesByName: Map<string, IndexedTypeDecl>;
	/** Attribute name → first-declaration-wins entry. */
	attributesByName: Map<string, IndexedAttributeDecl>;
	/** Type name → set of attribute names attached to it. */
	typeAttributeAssocs: Map<string, Set<string>>;

	/** All `file_contexts` entries in walk order (last-match-wins on lookup). */
	fileContexts: IndexedFileContextEntry[];
	/** Service name → entry. Last-write-wins; collisions diagnosed. */
	serviceContexts: Map<string, IndexedServiceContextEntry>;
	propertyContexts: IndexedPropertyContextEntry[];
	genfsContexts: IndexedGenfsContextEntry[];

	/** Macro name → definition. First-write-wins; collisions diagnosed. */
	macros: Map<string, IndexedMacroDefinition>;

	diagnostics: IndexDiagnostic[];
	stats: SepolicyIndexStats;
}

// --------------------------------------------------------------------------
// Denial-analyzer facet types.
//
// Each facet carries `source` + `confidence` provenance plus a `partial`
// flag so downstream wrappers don't need to backfill.
// --------------------------------------------------------------------------

/** Provenance tags shared by every facet. */
export interface FacetProvenance {
	source: "sepolicy-index" | "macro-match" | "heuristic" | "context-mismatch" | "audit2allow";
	confidence: "high" | "medium" | "low";
	/** True when the facet's evidence is incomplete (e.g. attribute-routed). */
	partial: boolean;
}

/** Direct-allow facet — always emitted; the audit2allow equivalent. */
export interface DirectAllowFacet extends FacetProvenance {
	/** Formatted `allow scontext tcontext:tclass perm;` rule. */
	rule: string;
	scontext: string;
	tcontext: string;
	tclass: string;
	permissions: string[];
}

/** Likely-macro facet — denial shape covers an existing macro's surface perms. */
export interface LikelyMacroFacet extends FacetProvenance {
	macroName: string;
	macroLine: number;
	macroFile?: string;
	suggestion: string;
	reason: string;
}

/** Possible-mislabel facet — `file_contexts` would assign a different type. */
export interface PossibleMislabelFacet extends FacetProvenance {
	path: string;
	denialTcontextType: string;
	expectedType: string;
	fileContextEntry?: { line: number; pathRegex: string; file: string };
	note: string;
}

/** Treble-risk facet — heuristic flag for system × vendor crossings. */
export interface TrebleRiskFacet extends FacetProvenance {
	scontextPartition: "system" | "vendor" | "unknown";
	tcontextPartition: "system" | "vendor" | "unknown";
	reason: string;
}

export interface SimilarRuleHit {
	rule: IndexedAllowRule;
}

/** Similar-existing-rules facet — always emitted (may have 0 hits). */
export interface SimilarRulesFacet extends FacetProvenance {
	hits: SimilarRuleHit[];
}

/** Neverallow-conflict facet — literal-match neverallows whose perms intersect. */
export interface NeverallowConflictFacet extends FacetProvenance {
	conflicts: IndexedNeverallowRule[];
	/** Honest disclaimer about attribute-routed misses. */
	note: string;
}

/** Multi-facet diagnosis for a single denial. */
export interface DenialAnalysis {
	denial: Denial;
	directAllow: DirectAllowFacet;
	likelyMacro?: LikelyMacroFacet;
	possibleMislabel?: PossibleMislabelFacet;
	trebleRisk?: TrebleRiskFacet;
	similarRules: SimilarRulesFacet;
	neverallowConflict?: NeverallowConflictFacet;
}
