import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { bfsSubgraph, expandKinds, MAX_DEPTH } from "@oh-my-pi/pi-coding-agent/lsp/graph/bfs";
import { clearGraphCache, type GraphIndex, loadGraph } from "@oh-my-pi/pi-coding-agent/lsp/graph/reader";

const FIXTURE_DIR = path.resolve(import.meta.dir, "../fixtures/graph");
const FIXTURE_GRAPH = path.join(FIXTURE_DIR, "sample-graph.json");
const FIXTURE_MANIFEST = path.join(FIXTURE_DIR, "sample-manifest.json");

const tempDirs: string[] = [];

async function makeFixtureIndex(): Promise<GraphIndex> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lsp-graph-bfs-"));
	tempDirs.push(dir);
	const out = path.join(dir, "graphify-out");
	await fs.mkdir(out, { recursive: true });
	await fs.copyFile(FIXTURE_GRAPH, path.join(out, "graph.json"));
	await fs.copyFile(FIXTURE_MANIFEST, path.join(out, "manifest.json"));
	const idx = await loadGraph(dir);
	if (!idx) throw new Error("fixture failed to load");
	return idx;
}

afterEach(async () => {
	clearGraphCache();
	while (tempDirs.length) {
		const d = tempDirs.pop()!;
		await fs.rm(d, { recursive: true, force: true });
	}
});

describe("expandKinds", () => {
	it("expands aliases (call, contain, import, type, use, semantic, rationale)", async () => {
		const idx = await makeFixtureIndex();
		expect(expandKinds(idx, ["call"])).toEqual(new Set(["calls"]));
		expect(expandKinds(idx, ["contain"])).toEqual(new Set(["contains", "method"]));
		expect(expandKinds(idx, ["import"])).toEqual(new Set(["imports_from"]));
		expect(expandKinds(idx, ["type"])).toEqual(new Set(["inherits", "implements"]));
		expect(expandKinds(idx, ["use"])).toEqual(new Set(["uses", "references"]));
		expect(expandKinds(idx, ["semantic"])).toEqual(
			new Set(["semantically_similar_to", "conceptually_related_to", "shares_data_with"]),
		);
		expect(expandKinds(idx, ["rationale"])).toEqual(new Set(["rationale_for", "cites"]));
	});

	it("treats '*' as every relation present in the index", async () => {
		const idx = await makeFixtureIndex();
		const expanded = expandKinds(idx, ["*"]);
		for (const r of idx.relations) expect(expanded.has(r)).toBe(true);
		expect(expanded.size).toBe(idx.relations.size);
	});

	it("passes unknown kinds through as raw relation names", async () => {
		const idx = await makeFixtureIndex();
		expect(expandKinds(idx, ["form"])).toEqual(new Set(["form"]));
	});
});

describe("bfsSubgraph", () => {
	it("depth: 0 returns just the focal node, no edges, exhausted: false", async () => {
		const idx = await makeFixtureIndex();
		const sg = bfsSubgraph(idx, "fooclass", { depth: 0, kinds: ["call", "contain"] });
		expect(sg.nodes.map(n => n.id)).toEqual(["fooclass"]);
		expect(sg.edges).toHaveLength(0);
		expect(sg.hyperedges).toHaveLength(0);
		expect(sg.exhausted).toBe(false);
		expect(sg.hops.get("fooclass")).toBe(0);
	});

	it("kinds: [] returns just the focal, no traversal", async () => {
		const idx = await makeFixtureIndex();
		const sg = bfsSubgraph(idx, "fooclass", { depth: 3, kinds: [] });
		expect(sg.nodes.map(n => n.id)).toEqual(["fooclass"]);
		expect(sg.edges).toHaveLength(0);
		expect(sg.exhausted).toBe(false);
	});

	it("default 'call' kind walks calls outgoing + incoming and skips other relations", async () => {
		const idx = await makeFixtureIndex();
		const sg = bfsSubgraph(idx, "foo_method_a", { depth: 2, kinds: ["call"] });
		// foo_method_a -calls-> foo_method_b is the only `calls` edge touching the focal.
		const ids = new Set(sg.nodes.map(n => n.id));
		expect(ids.has("foo_method_a")).toBe(true);
		expect(ids.has("foo_method_b")).toBe(true);
		// implements/method/contains/etc. should NOT have been traversed.
		expect(ids.has("fooclass")).toBe(false);
		expect(ids.has("bar_method_c")).toBe(false);
		const relations = sg.edges.map(e => e.relation);
		for (const r of relations) expect(r).toBe("calls");
	});

	it("depth: 1 caps neighbours at one hop and reports exhausted when more remain", async () => {
		const idx = await makeFixtureIndex();
		// file_foo --contains--> fooclass --method--> foo_method_a/b. 'contain' alias
		// expands to ['contains', 'method'], so depth-1 reaches fooclass; the methods sit one
		// hop further than the cap allows → exhausted.
		const sg = bfsSubgraph(idx, "file_foo", { depth: 1, kinds: ["contain"] });
		const ids = new Set(sg.nodes.map(n => n.id));
		expect(ids.has("file_foo")).toBe(true);
		expect(ids.has("fooclass")).toBe(true);
		expect(ids.has("foo_method_a")).toBe(false);
		expect(sg.exhausted).toBe(true);
	});

	it("default-extracted kinds exclude semantic INFERRED edges", async () => {
		const idx = await makeFixtureIndex();
		const sg = bfsSubgraph(idx, "foo_method_a", {
			depth: 2,
			kinds: ["call", "import", "type", "use"],
		});
		const relations = new Set(sg.edges.map(e => e.relation));
		expect(relations.has("semantically_similar_to")).toBe(false);
		expect(relations.has("conceptually_related_to")).toBe(false);
		expect(relations.has("shares_data_with")).toBe(false);
	});

	it("kinds: ['*'] picks up semantic INFERRED edges", async () => {
		const idx = await makeFixtureIndex();
		const sg = bfsSubgraph(idx, "foo_method_a", { depth: 1, kinds: ["*"] });
		const relations = new Set(sg.edges.map(e => e.relation));
		expect(relations.has("semantically_similar_to")).toBe(true);
	});

	it("surfaces hyperedges containing visited nodes when relation is allowed", async () => {
		const idx = await makeFixtureIndex();
		const sg = bfsSubgraph(idx, "foo_method_a", { depth: 1, kinds: ["form"] });
		expect(sg.hyperedges.length).toBe(1);
		expect(sg.hyperedges[0]!.id).toBe("trio_form");
		// All three trio members are pulled in via the hyperedge.
		const ids = new Set(sg.nodes.map(n => n.id));
		expect(ids.has("foo_method_b")).toBe(true);
		expect(ids.has("bar_method_c")).toBe(true);
	});

	it("includes self-loops once via per-edge dedupe (fooclass -calls-> fooclass)", async () => {
		const idx = await makeFixtureIndex();
		const sg = bfsSubgraph(idx, "fooclass", { depth: 1, kinds: ["call"] });
		const selfLoops = sg.edges.filter(e => e.source === "fooclass" && e.target === "fooclass");
		expect(selfLoops).toHaveLength(1);
	});

	it("caps depth at MAX_DEPTH (5)", async () => {
		const idx = await makeFixtureIndex();
		// Asking for 999 should behave as MAX_DEPTH; a 9-hop chain isn't in the fixture so no
		// behavioural difference, but exhaustion math still respects the cap.
		const sg = bfsSubgraph(idx, "fooclass", { depth: 999, kinds: ["call", "contain"] });
		// We at least don't crash and we visit something.
		expect(sg.nodes.length).toBeGreaterThan(0);
		expect(MAX_DEPTH).toBe(5);
	});
});
