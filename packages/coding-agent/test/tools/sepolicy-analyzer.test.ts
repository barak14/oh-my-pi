import { describe, expect, it } from "bun:test";
import {
	analyzeDenial,
	parseContextType,
	permissionSetIntersects,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/analyzer";
import type {
	Denial,
	IndexedAllowRule,
	IndexedFileContextEntry,
	IndexedMacroDefinition,
	IndexedNeverallowRule,
	SepolicyIndex,
	TePermissionSet,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/types";

// --- synthetic-index helpers ------------------------------------------------

interface IndexShape {
	allows?: IndexedAllowRule[];
	neverallows?: IndexedNeverallowRule[];
	fileContexts?: IndexedFileContextEntry[];
	macros?: IndexedMacroDefinition[];
}

function pushUnique<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

function makeIndex(shape: IndexShape): SepolicyIndex {
	const allowsByContext = new Map<string, IndexedAllowRule[]>();
	const allowsByTcontextClass = new Map<string, IndexedAllowRule[]>();
	for (const rule of shape.allows ?? []) {
		const tk = Array.isArray(rule.tclass) ? rule.tclass.join(",") : rule.tclass;
		pushUnique(allowsByContext, `${rule.scontext}::${rule.tcontext}::${tk}`, rule);
		pushUnique(allowsByTcontextClass, `${rule.tcontext}::${tk}`, rule);
	}
	const neverallowsByContext = new Map<string, IndexedNeverallowRule[]>();
	for (const rule of shape.neverallows ?? []) {
		const tk = Array.isArray(rule.tclass) ? rule.tclass.join(",") : rule.tclass;
		pushUnique(neverallowsByContext, `${rule.scontext}::${rule.tcontext}::${tk}`, rule);
	}
	const macros = new Map<string, IndexedMacroDefinition>();
	for (const m of shape.macros ?? []) macros.set(m.name, m);
	return {
		allowsByContext,
		neverallowsByContext,
		dontauditsByContext: new Map(),
		allowsByTcontextClass,
		typesByName: new Map(),
		attributesByName: new Map(),
		typeAttributeAssocs: new Map(),
		fileContexts: shape.fileContexts ?? [],
		serviceContexts: new Map(),
		propertyContexts: [],
		genfsContexts: [],
		macros,
		diagnostics: [],
		stats: {
			teFiles: 0,
			fileContextsLines: 0,
			serviceContextsLines: 0,
			propertyContextsLines: 0,
			genfsContextsLines: 0,
			macroDefinitions: 0,
			durationMs: 0,
		},
	};
}

function makeDenial(
	overrides: Partial<Denial> & Pick<Denial, "scontext" | "tcontext" | "tclass" | "permissions">,
): Denial {
	return { permissive: false, line: 1, ...overrides };
}

function allow(
	scontext: string,
	tcontext: string,
	tclass: string,
	permissions: string[],
	file: string,
	line: number,
): IndexedAllowRule {
	return {
		kind: "allow",
		scontext,
		tcontext,
		tclass,
		permissions: { kind: "list", permissions },
		line,
		file,
	};
}

function neverallow(
	scontext: string,
	tcontext: string,
	tclass: string,
	permissions: TePermissionSet,
	file: string,
	line: number,
): IndexedNeverallowRule {
	return {
		kind: "neverallow",
		scontext,
		tcontext,
		tclass,
		permissions,
		line,
		file,
	};
}

function fileCtx(pathRegex: string, type: string, file: string, line: number): IndexedFileContextEntry {
	return {
		pathRegex,
		context: { user: "u", role: "object_r", type, level: "s0" },
		line,
		file,
	};
}

function macro(
	name: string,
	permissionShape: { tclass: string; permissions: string[] }[],
	file: string,
	line: number,
): IndexedMacroDefinition {
	return { name, body: "", line, permissionShape, file };
}

// --- parseContextType ------------------------------------------------------

describe("parseContextType", () => {
	it("extracts the type from a process context", () => {
		expect(parseContextType("u:r:foo:s0")).toBe("foo");
	});
	it("handles object_r and MLS categories", () => {
		expect(parseContextType("u:object_r:bar:s0")).toBe("bar");
		expect(parseContextType("u:object_r:bar:s0:c0,c1024")).toBe("bar");
	});
	it("returns null on malformed input", () => {
		expect(parseContextType("not-a-context")).toBeNull();
		expect(parseContextType("u:r")).toBeNull();
		expect(parseContextType("::foo:s0")).toBeNull();
	});
});

// --- direct allow ----------------------------------------------------------

describe("analyzeDenial — direct allow facet", () => {
	it("formats single-perm as a bare token, with provenance", () => {
		const denial = makeDenial({
			scontext: "u:r:foo:s0",
			tcontext: "u:object_r:bar:s0",
			tclass: "file",
			permissions: ["read"],
		});
		const r = analyzeDenial(denial, makeIndex({}));
		expect(r.directAllow.rule).toBe("allow foo bar:file read;");
		expect(r.directAllow.source).toBe("audit2allow");
		expect(r.directAllow.confidence).toBe("high");
		expect(r.directAllow.partial).toBe(false);
	});

	it("formats multi-perm as a brace block", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "binder",
				permissions: ["call", "transfer"],
			}),
			makeIndex({}),
		);
		expect(r.directAllow.rule).toBe("allow foo bar:binder { call transfer };");
	});
});

// --- possible mislabel -----------------------------------------------------

describe("analyzeDenial — possibleMislabel facet", () => {
	it("emits high-confidence mislabel for the msr_device case", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:msr_loader:s0",
				tcontext: "u:object_r:vendor_block_device:s0",
				tclass: "chr_file",
				permissions: ["read", "write"],
				path: "/dev/msr0",
			}),
			makeIndex({
				fileContexts: [fileCtx("/dev/msr[0-9]+", "msr_device", "device/qcom/sepolicy/file_contexts", 42)],
			}),
		);
		expect(r.possibleMislabel).toBeDefined();
		expect(r.possibleMislabel!.expectedType).toBe("msr_device");
		expect(r.possibleMislabel!.confidence).toBe("high");
		expect(r.possibleMislabel!.note).toMatch(/restorecon/);
	});

	it("does NOT emit when path matches a row whose type equals tcontext", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:msr_device:s0",
				tclass: "chr_file",
				permissions: ["read"],
				path: "/dev/msr0",
			}),
			makeIndex({ fileContexts: [fileCtx("/dev/msr[0-9]+", "msr_device", "fc", 1)] }),
		);
		expect(r.possibleMislabel).toBeUndefined();
	});

	it("emits low-confidence mislabel when no file_contexts row matches", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:default_file:s0",
				tclass: "file",
				permissions: ["read"],
				path: "/some/uncovered/path",
			}),
			makeIndex({ fileContexts: [fileCtx("/dev/msr[0-9]+", "msr_device", "fc", 1)] }),
		);
		expect(r.possibleMislabel).toBeDefined();
		expect(r.possibleMislabel!.expectedType).toBe("(no file_contexts entry)");
		expect(r.possibleMislabel!.confidence).toBe("low");
	});

	it("does NOT emit when the denial has no path", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "binder",
				permissions: ["call"],
			}),
			makeIndex({ fileContexts: [fileCtx("/.*", "something", "fc", 1)] }),
		);
		expect(r.possibleMislabel).toBeUndefined();
	});

	it("honours last-match-wins among multiple file_contexts rows", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:default_file:s0",
				tclass: "file",
				permissions: ["read"],
				path: "/dev/msr0",
			}),
			makeIndex({
				fileContexts: [
					fileCtx("/dev/.*", "generic_dev", "fc1", 1),
					fileCtx("/dev/msr[0-9]+", "msr_device", "fc2", 5),
				],
			}),
		);
		expect(r.possibleMislabel!.expectedType).toBe("msr_device");
	});
});

// --- likely macro ----------------------------------------------------------

describe("analyzeDenial — likelyMacro facet", () => {
	it("suggests binder_call(scontext, tcontext) on a (binder, call+transfer) shape match", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:client_app:s0",
				tcontext: "u:object_r:server_service:s0",
				tclass: "binder",
				permissions: ["call", "transfer"],
			}),
			makeIndex({
				macros: [
					macro(
						"binder_call",
						[{ tclass: "binder", permissions: ["call", "transfer"] }],
						"system/sepolicy/public/te_macros",
						7,
					),
				],
			}),
		);
		expect(r.likelyMacro).toBeDefined();
		expect(r.likelyMacro!.macroName).toBe("binder_call");
		expect(r.likelyMacro!.suggestion).toBe("binder_call(client_app, server_service)");
		expect(r.likelyMacro!.source).toBe("macro-match");
		expect(r.likelyMacro!.confidence).toBe("medium");
	});

	it("prefers the closest-fit macro (smallest superset)", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({
				macros: [
					macro("broad_io", [{ tclass: "file", permissions: ["read", "write"] }], "tm", 1),
					macro("narrow_read", [{ tclass: "file", permissions: ["read"] }], "tm", 5),
				],
			}),
		);
		expect(r.likelyMacro!.macroName).toBe("narrow_read");
	});

	it("does NOT emit when no macro's perms are a superset of the denial's", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "file",
				permissions: ["read", "write"],
			}),
			makeIndex({
				macros: [macro("read_only", [{ tclass: "file", permissions: ["read"] }], "tm", 1)],
			}),
		);
		expect(r.likelyMacro).toBeUndefined();
	});

	it("does NOT emit when no macro's tclass matches", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "binder",
				permissions: ["call"],
			}),
			makeIndex({
				macros: [macro("file_read", [{ tclass: "file", permissions: ["call"] }], "tm", 1)],
			}),
		);
		expect(r.likelyMacro).toBeUndefined();
	});
});

// --- treble risk -----------------------------------------------------------

describe("analyzeDenial — trebleRisk facet", () => {
	it("flags vendor scontext × system tcontext", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:vendor_foo:s0",
				tcontext: "u:object_r:system_bar:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({}),
		);
		expect(r.trebleRisk).toBeDefined();
		expect(r.trebleRisk!.scontextPartition).toBe("vendor");
		expect(r.trebleRisk!.tcontextPartition).toBe("system");
		expect(r.trebleRisk!.confidence).toBe("low");
	});

	it("does NOT emit when both partitions are unknown", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:custom_thing:s0",
				tcontext: "u:object_r:another_custom:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({}),
		);
		expect(r.trebleRisk).toBeUndefined();
	});

	it("does NOT emit on same-partition pairs", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:system_foo:s0",
				tcontext: "u:object_r:system_bar:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({}),
		);
		expect(r.trebleRisk).toBeUndefined();
	});

	it("does NOT emit when only one side is classifiable", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:vendor_foo:s0",
				tcontext: "u:object_r:custom_thing:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({}),
		);
		expect(r.trebleRisk).toBeUndefined();
	});
});

// --- similar rules ---------------------------------------------------------

describe("analyzeDenial — similarRules facet", () => {
	it("returns up to 5 hits keyed by tcontext + tclass", () => {
		const rules: IndexedAllowRule[] = [];
		for (let i = 1; i <= 7; i++) {
			rules.push(allow(`domain_${i}`, "shared_t", "file", ["read"], `te${i}.te`, i));
		}
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:other:s0",
				tcontext: "u:object_r:shared_t:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({ allows: rules }),
		);
		expect(r.similarRules.hits).toHaveLength(5);
		expect(r.similarRules.hits[0]!.rule.scontext).toBe("domain_1");
		expect(r.similarRules.hits[4]!.rule.scontext).toBe("domain_5");
	});

	it("always emits the facet (zero hits permitted)", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:lonely_t:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({}),
		);
		expect(r.similarRules.hits).toEqual([]);
		expect(r.similarRules.source).toBe("sepolicy-index");
	});
});

// --- neverallow conflict ---------------------------------------------------

describe("analyzeDenial — neverallowConflict facet", () => {
	it("emits when scontext+tcontext+tclass match and perms intersect", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:untrusted_app:s0",
				tcontext: "u:object_r:system_data_file:s0",
				tclass: "file",
				permissions: ["write"],
			}),
			makeIndex({
				neverallows: [
					neverallow(
						"untrusted_app",
						"system_data_file",
						"file",
						{ kind: "list", permissions: ["write", "append"] },
						"foo.te",
						12,
					),
				],
			}),
		);
		expect(r.neverallowConflict).toBeDefined();
		expect(r.neverallowConflict!.confidence).toBe("medium");
		expect(r.neverallowConflict!.partial).toBe(true);
		expect(r.neverallowConflict!.note).toMatch(/attribute-routed/);
	});

	it("does NOT emit when neverallow grants different perms", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({
				neverallows: [neverallow("foo", "bar", "file", { kind: "list", permissions: ["write"] }, "a.te", 1)],
			}),
		);
		expect(r.neverallowConflict).toBeUndefined();
	});

	it("treats `*` as intersecting any non-empty denial", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({
				neverallows: [neverallow("foo", "bar", "file", { kind: "all" }, "a.te", 1)],
			}),
		);
		expect(r.neverallowConflict).toBeDefined();
	});

	it("treats `~{ a }` as intersecting when the denial has any non-listed perm", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "file",
				permissions: ["write"],
			}),
			makeIndex({
				neverallows: [neverallow("foo", "bar", "file", { kind: "complement", permissions: ["read"] }, "a.te", 1)],
			}),
		);
		expect(r.neverallowConflict).toBeDefined();
	});

	it("does NOT emit when `~{ read }` covers the denial's exactly-`read` perms", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:foo:s0",
				tcontext: "u:object_r:bar:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({
				neverallows: [neverallow("foo", "bar", "file", { kind: "complement", permissions: ["read"] }, "a.te", 1)],
			}),
		);
		expect(r.neverallowConflict).toBeUndefined();
	});
});

// --- permissionSetIntersects (low-level helper sanity) ---------------------

describe("permissionSetIntersects", () => {
	it("returns false for empty denial perms", () => {
		expect(permissionSetIntersects({ kind: "all" }, new Set())).toBe(false);
	});
	it("list intersects on any shared perm", () => {
		expect(permissionSetIntersects({ kind: "list", permissions: ["read", "write"] }, new Set(["write"]))).toBe(true);
	});
});

// --- empty world -----------------------------------------------------------

describe("analyzeDenial — empty-tree case", () => {
	it("emits only direct allow + (empty) similar rules when nothing applies", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:custom_domain:s0",
				tcontext: "u:object_r:custom_target:s0",
				tclass: "file",
				permissions: ["read"],
			}),
			makeIndex({}),
		);
		expect(r.directAllow).toBeDefined();
		expect(r.similarRules.hits).toEqual([]);
		expect(r.likelyMacro).toBeUndefined();
		expect(r.possibleMislabel).toBeUndefined();
		expect(r.trebleRisk).toBeUndefined();
		expect(r.neverallowConflict).toBeUndefined();
	});
});

// --- provenance sweep ------------------------------------------------------

describe("analyzeDenial — provenance tags on each facet", () => {
	it("tags every emitted facet with source + confidence + partial", () => {
		const r = analyzeDenial(
			makeDenial({
				scontext: "u:r:vendor_thing:s0",
				tcontext: "u:object_r:system_data_file:s0",
				tclass: "file",
				permissions: ["read"],
				path: "/data/thing",
			}),
			makeIndex({
				allows: [allow("other_dom", "system_data_file", "file", ["read"], "a.te", 5)],
				fileContexts: [fileCtx("/data/thing", "data_thing_file", "fc", 3)],
				macros: [macro("read_file", [{ tclass: "file", permissions: ["read"] }], "tm", 1)],
				neverallows: [
					neverallow(
						"vendor_thing",
						"system_data_file",
						"file",
						{ kind: "list", permissions: ["read"] },
						"np.te",
						7,
					),
				],
			}),
		);
		expect(r.directAllow.source).toBe("audit2allow");
		expect(r.directAllow.partial).toBe(false);
		expect(r.similarRules.source).toBe("sepolicy-index");
		expect(r.likelyMacro!.source).toBe("macro-match");
		expect(r.possibleMislabel!.source).toBe("context-mismatch");
		expect(r.trebleRisk!.source).toBe("heuristic");
		expect(r.neverallowConflict!.source).toBe("sepolicy-index");
		expect(r.neverallowConflict!.partial).toBe(true);
	});
});
