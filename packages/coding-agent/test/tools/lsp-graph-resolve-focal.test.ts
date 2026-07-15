import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearGraphCache, type GraphIndex, loadGraph } from "@oh-my-pi/pi-coding-agent/lsp/graph/reader";
import { resolveFocal, type WorkspaceSymbolHit } from "@oh-my-pi/pi-coding-agent/lsp/graph/resolve-focal";

const FIXTURE_DIR = path.resolve(import.meta.dir, "../fixtures/graph");
const FIXTURE_GRAPH = path.join(FIXTURE_DIR, "sample-graph.json");
const FIXTURE_MANIFEST = path.join(FIXTURE_DIR, "sample-manifest.json");
const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");

const tempDirs: string[] = [];

async function makeFixtureIndex(): Promise<GraphIndex> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lsp-graph-resolve-"));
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

describe("resolveFocal", () => {
	it("resolves a graphify node id directly", async () => {
		const idx = await makeFixtureIndex();
		const r = await resolveFocal(idx, "fooclass");
		expect(r.kind).toBe("resolved");
		if (r.kind === "resolved") expect(r.node.label).toBe("FooClass");
	});

	it("falls through to other shapes when node-id format does not match the index", async () => {
		const idx = await makeFixtureIndex();
		// looks like a node id but not present → must NOT resolve via shape 1.
		// Will fall through to label-match (no hits) and report missing.
		const r = await resolveFocal(idx, "nonexistent_node_id");
		expect(r.kind).toBe("missing");
	});

	it("resolves file:line to the floor-matching node", async () => {
		const idx = await makeFixtureIndex();
		const r = await resolveFocal(idx, "src/foo.ts:5");
		expect(r.kind).toBe("resolved");
		if (r.kind === "resolved") expect(r.node.id).toBe("fooclass");
	});

	it("file:line:col ignores column and floor-matches by line", async () => {
		const idx = await makeFixtureIndex();
		const r = await resolveFocal(idx, "src/foo.ts:5:42");
		expect(r.kind).toBe("resolved");
		if (r.kind === "resolved") expect(r.node.id).toBe("fooclass");
	});

	it("file:line floor-matches when no node lives on the exact line", async () => {
		const idx = await makeFixtureIndex();
		// Line 7 → largest L<= 7 is L5 (fooclass).
		const r = await resolveFocal(idx, "src/foo.ts:7");
		expect(r.kind).toBe("resolved");
		if (r.kind === "resolved") expect(r.node.id).toBe("fooclass");
	});

	it("file:line returns ambiguity when multiple nodes share that line", async () => {
		const idx = await makeFixtureIndex();
		// Two nodes at L10: foo_method_a and foo_helper_at_10.
		const r = await resolveFocal(idx, "src/foo.ts:10");
		expect(r.kind).toBe("ambiguous");
		if (r.kind === "ambiguous") {
			const ids = r.candidates.map(c => c.id).sort();
			expect(ids).toEqual(["foo_helper_at_10", "foo_method_a"]);
		}
	});

	it("file:line below every node returns missing", async () => {
		const idx = await makeFixtureIndex();
		// File exists but earliest node is L1; "L0" → no floor match.
		const r = await resolveFocal(idx, "src/foo.ts:0");
		expect(r.kind).toBe("missing");
	});

	it("symbol name resolves via injected workspaceSymbol pivot", async () => {
		const idx = await makeFixtureIndex();
		const lspWorkspaceSymbol = async (q: string): Promise<WorkspaceSymbolHit[]> => {
			expect(q).toBe("methodB");
			return [{ name: "methodB", file: "src/foo.ts", line: 20 }];
		};
		const r = await resolveFocal(idx, "methodB", lspWorkspaceSymbol);
		expect(r.kind).toBe("resolved");
		if (r.kind === "resolved") expect(r.node.id).toBe("foo_method_b");
	});

	it("symbol name falls back to label match when no LSP is provided", async () => {
		const idx = await makeFixtureIndex();
		const r = await resolveFocal(idx, "BarClass");
		expect(r.kind).toBe("resolved");
		if (r.kind === "resolved") expect(r.node.id).toBe("barclass");
	});

	it("returns missing when label/LSP both yield nothing", async () => {
		const idx = await makeFixtureIndex();
		const r = await resolveFocal(idx, "DoesNotExist");
		expect(r.kind).toBe("missing");
	});

	it("smoke: resolves 'warmupLspServers' against the live OMP graph", async () => {
		const stat = await fs.stat(path.join(REPO_ROOT, "graphify-out", "graph.json")).catch(() => null);
		if (!stat) return; // env without graphify-out
		const idx = await loadGraph(REPO_ROOT);
		expect(idx).not.toBeNull();
		const targetFile = "packages/coding-agent/src/lsp/index.ts";
		// Discover the current line by reading the graph node directly. The live
		// graph.json mutates every commit via graphify's post-commit hook, so we
		// can't pin an exact line number — instead, locate the node and pass its
		// own line back through the LSP-pivot path. The contract under test is
		// "the resolver finds a known symbol via the LSP pivot", not a specific
		// position.
		const knownNode = (idx as GraphIndex).nodesById.get("lsp_index_warmuplspservers");
		expect(knownNode).toBeDefined();
		expect(knownNode!.source_file).toBe(targetFile);
		const liveLine = Number((knownNode!.source_location ?? "L0").slice(1));
		expect(liveLine).toBeGreaterThan(0);
		const lspWorkspaceSymbol = async (q: string): Promise<WorkspaceSymbolHit[]> => {
			expect(q).toBe("warmupLspServers");
			return [{ name: "warmupLspServers", file: targetFile, line: liveLine }];
		};
		const r = await resolveFocal(idx as GraphIndex, "warmupLspServers", lspWorkspaceSymbol);
		expect(r.kind).toBe("resolved");
		if (r.kind === "resolved") {
			expect(r.node.source_file).toBe(targetFile);
			expect(r.node.id).toBe("lsp_index_warmuplspservers");
		}
	});
});
