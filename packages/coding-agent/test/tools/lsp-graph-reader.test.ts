import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	clearGraphCache,
	type GraphIndex,
	loadGraph,
	parseSourceLocation,
} from "@oh-my-pi/pi-coding-agent/lsp/graph/reader";

const FIXTURE_DIR = path.resolve(import.meta.dir, "../fixtures/graph");
const FIXTURE_GRAPH = path.join(FIXTURE_DIR, "sample-graph.json");
const FIXTURE_MANIFEST = path.join(FIXTURE_DIR, "sample-manifest.json");
const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const REPO_GRAPH = path.join(REPO_ROOT, "graphify-out", "graph.json");

const tempDirs: string[] = [];

async function makeWorkspaceWithGraph(opts: { manifest?: boolean } = {}): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lsp-graph-reader-"));
	tempDirs.push(dir);
	const out = path.join(dir, "graphify-out");
	await fs.mkdir(out, { recursive: true });
	await fs.copyFile(FIXTURE_GRAPH, path.join(out, "graph.json"));
	if (opts.manifest !== false) {
		await fs.copyFile(FIXTURE_MANIFEST, path.join(out, "manifest.json"));
	}
	return dir;
}

afterEach(async () => {
	clearGraphCache();
	while (tempDirs.length) {
		const d = tempDirs.pop()!;
		await fs.rm(d, { recursive: true, force: true });
	}
});

describe("loadGraph", () => {
	it("returns null when graphify-out/graph.json is missing", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lsp-graph-reader-empty-"));
		tempDirs.push(dir);
		const result = await loadGraph(dir);
		expect(result).toBeNull();
	});

	it("loads the fixture and indexes nodes by id", async () => {
		const dir = await makeWorkspaceWithGraph();
		const idx = (await loadGraph(dir)) as GraphIndex;
		expect(idx).not.toBeNull();
		expect(idx.nodesById.size).toBeGreaterThanOrEqual(8);
		expect(idx.nodesById.get("fooclass")?.label).toBe("FooClass");
	});

	it("indexes nodes by source_file sorted by line", async () => {
		const dir = await makeWorkspaceWithGraph();
		const idx = (await loadGraph(dir)) as GraphIndex;
		const fooNodes = idx.nodesByFile.get("src/foo.ts") ?? [];
		expect(fooNodes.length).toBeGreaterThanOrEqual(4);
		const lines = fooNodes.map(n => parseSourceLocation(n.source_location));
		const sorted = [...lines].sort((a, b) => a - b);
		expect(lines).toEqual(sorted);
	});

	it("populates edge indices from links (not edges)", async () => {
		const dir = await makeWorkspaceWithGraph();
		const idx = (await loadGraph(dir)) as GraphIndex;
		expect(idx.edges.length).toBeGreaterThanOrEqual(15);
		expect(idx.edgesBySource.get("fooclass")?.length).toBeGreaterThan(0);
		expect(idx.edgesByTarget.get("fooclass")?.length).toBeGreaterThan(0);
	});

	it("collects relations including hyperedge relations", async () => {
		const dir = await makeWorkspaceWithGraph();
		const idx = (await loadGraph(dir)) as GraphIndex;
		for (const r of [
			"calls",
			"contains",
			"method",
			"imports_from",
			"inherits",
			"implements",
			"uses",
			"references",
			"semantically_similar_to",
			"conceptually_related_to",
			"shares_data_with",
			"rationale_for",
			"cites",
			"form",
		]) {
			expect(idx.relations.has(r)).toBe(true);
		}
	});

	it("indexes hyperedges by participating node", async () => {
		const dir = await makeWorkspaceWithGraph();
		const idx = (await loadGraph(dir)) as GraphIndex;
		expect(idx.hyperedges.length).toBeGreaterThanOrEqual(1);
		const trio = idx.hyperedgesByNode.get("foo_method_a") ?? [];
		expect(trio.length).toBe(1);
		expect(trio[0]!.id).toBe("trio_form");
	});

	it("captures manifest mtime when manifest.json is present", async () => {
		const dir = await makeWorkspaceWithGraph();
		const idx = (await loadGraph(dir)) as GraphIndex;
		expect(idx.manifestMtime).not.toBeNull();
		expect(typeof idx.manifestMtime).toBe("number");
	});

	it("treats missing manifest.json as null mtime (not fatal)", async () => {
		const dir = await makeWorkspaceWithGraph({ manifest: false });
		const idx = (await loadGraph(dir)) as GraphIndex;
		expect(idx.manifestMtime).toBeNull();
	});

	it("caches per-cwd and re-uses on repeat calls", async () => {
		const dir = await makeWorkspaceWithGraph();
		const a = await loadGraph(dir);
		const b = await loadGraph(dir);
		expect(a).toBe(b);
	});

	it("invalidates cache when manifest mtime changes", async () => {
		const dir = await makeWorkspaceWithGraph();
		const a = await loadGraph(dir);
		// bump manifest mtime
		const m = path.join(dir, "graphify-out", "manifest.json");
		const future = new Date(Date.now() + 60_000);
		await fs.utimes(m, future, future);
		const b = await loadGraph(dir);
		expect(b).not.toBe(a);
	});

	it("clearGraphCache(cwd) drops one entry; clearGraphCache() drops all", async () => {
		const dir = await makeWorkspaceWithGraph();
		const a = await loadGraph(dir);
		clearGraphCache(dir);
		const b = await loadGraph(dir);
		expect(b).not.toBe(a);
		clearGraphCache();
		const c = await loadGraph(dir);
		expect(c).not.toBe(b);
	});

	it("throws on malformed graph.json", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lsp-graph-reader-bad-"));
		tempDirs.push(dir);
		await fs.mkdir(path.join(dir, "graphify-out"), { recursive: true });
		await Bun.write(path.join(dir, "graphify-out", "graph.json"), "{ not valid json");
		await expect(loadGraph(dir)).rejects.toThrow();
	});

	it("schema fingerprint: live OMP graphify-out/graph.json keeps the documented top-level keys", async () => {
		const stat = await fs.stat(REPO_GRAPH).catch(() => null);
		if (!stat) {
			// Local dev environment without graphify-out — skip silently rather than fail.
			return;
		}
		const text = await Bun.file(REPO_GRAPH).text();
		const raw = JSON.parse(text) as Record<string, unknown>;
		const keys = new Set(Object.keys(raw));
		for (const k of ["directed", "multigraph", "graph", "nodes", "links", "hyperedges"]) {
			expect(keys.has(k)).toBe(true);
		}
	});
});
