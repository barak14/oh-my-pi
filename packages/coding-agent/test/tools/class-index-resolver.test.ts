import { describe, expect, it } from "bun:test";
import { lookupByName } from "@oh-my-pi/pi-coding-agent/lsp/protocol/class-index/resolver";
import type { ClassIndex, ClassIndexEntry } from "@oh-my-pi/pi-coding-agent/lsp/protocol/class-index/types";

function entry(overrides: Partial<ClassIndexEntry>): ClassIndexEntry {
	return {
		fqn: "x.A",
		simpleName: "A",
		packageName: "x",
		file: "x/A.java",
		rootLabel: ".",
		kind: "class",
		language: "java",
		line: 1,
		col: 1,
		...overrides,
	};
}

function indexFrom(entries: ClassIndexEntry[]): ClassIndex {
	const byFqn = new Map<string, ClassIndexEntry[]>();
	const bySimpleName = new Map<string, ClassIndexEntry[]>();
	for (const e of entries) {
		const fl = byFqn.get(e.fqn) ?? [];
		fl.push(e);
		byFqn.set(e.fqn, fl);
		const sl = bySimpleName.get(e.simpleName) ?? [];
		sl.push(e);
		bySimpleName.set(e.simpleName, sl);
	}
	return {
		byFqn,
		bySimpleName,
		entries,
		diagnostics: [],
		stats: {
			filesScanned: entries.length,
			typesIndexed: entries.length,
			durationMs: 0,
			rootsSkipped: 0,
		},
	};
}

describe("lookupByName", () => {
	it("returns `unique` for a single FQN match", () => {
		const r = lookupByName(indexFrom([entry({ fqn: "x.A" })]), "x.A");
		expect(r.kind).toBe("unique");
		if (r.kind === "unique") expect(r.entry.fqn).toBe("x.A");
	});

	it("returns `multipleRoots` when the same FQN exists in 2+ trees", () => {
		const idx = indexFrom([entry({ fqn: "x.A", rootLabel: "tree-a" }), entry({ fqn: "x.A", rootLabel: "tree-b" })]);
		const r = lookupByName(idx, "x.A");
		expect(r.kind).toBe("multipleRoots");
		if (r.kind === "multipleRoots") {
			expect(r.entries.map(e => e.rootLabel).sort()).toEqual(["tree-a", "tree-b"]);
		}
	});

	it("falls back to short-name lookup when the FQN does not match", () => {
		const r = lookupByName(indexFrom([entry({ fqn: "x.A", simpleName: "A" })]), "A");
		expect(r.kind).toBe("unique");
	});

	it("returns `ambiguousShortName` when one short name maps to several distinct FQNs", () => {
		const idx = indexFrom([entry({ fqn: "a.Foo", simpleName: "Foo" }), entry({ fqn: "b.Foo", simpleName: "Foo" })]);
		const r = lookupByName(idx, "Foo");
		expect(r.kind).toBe("ambiguousShortName");
		if (r.kind === "ambiguousShortName") {
			expect(r.entries.map(e => e.fqn).sort()).toEqual(["a.Foo", "b.Foo"]);
		}
	});

	it("treats short-name with all entries sharing one FQN as `multipleRoots`", () => {
		const idx = indexFrom([
			entry({ fqn: "a.Foo", simpleName: "Foo", rootLabel: "tree-a" }),
			entry({ fqn: "a.Foo", simpleName: "Foo", rootLabel: "tree-b" }),
		]);
		const r = lookupByName(idx, "Foo");
		expect(r.kind).toBe("multipleRoots");
	});

	it("returns `notFound` for unknown short names", () => {
		const idx = indexFrom([entry({ fqn: "x.A", simpleName: "A" })]);
		expect(lookupByName(idx, "Ghost").kind).toBe("notFound");
	});

	it("returns `notFound` for a dot-named query that matches no FQN and no short name", () => {
		const idx = indexFrom([entry({ fqn: "x.A", simpleName: "A" })]);
		expect(lookupByName(idx, "x.Ghost").kind).toBe("notFound");
	});

	it("treats an unknown dotted name as not-found rather than splitting on the dot", () => {
		// Caller passed "android.hardware.camera2.Foo" — index has only the short name "Foo".
		const idx = indexFrom([entry({ fqn: "y.Foo", simpleName: "Foo" })]);
		const r = lookupByName(idx, "android.hardware.camera2.Foo");
		expect(r.kind).toBe("notFound");
	});
});
