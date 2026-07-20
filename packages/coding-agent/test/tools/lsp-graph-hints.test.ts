import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearGraphHintCache, findGraphHintTarget, formatGraphHint } from "@oh-my-pi/pi-coding-agent/lsp/graph/hints";
import { clearGraphCache } from "@oh-my-pi/pi-coding-agent/lsp/graph/reader";
import * as gitModule from "@oh-my-pi/pi-coding-agent/utils/git";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "graph", "sample-graph.json");

async function writeGraph(tmp: TempDir, manifestMtimeMs?: number): Promise<void> {
	const out = path.join(tmp.path(), "graphify-out");
	await Bun.write(path.join(out, "graph.json"), Bun.file(FIXTURE));
	const manifestPath = path.join(out, "manifest.json");
	await Bun.write(manifestPath, "{}");
	if (manifestMtimeMs !== undefined) {
		const t = new Date(manifestMtimeMs);
		await fs.utimes(manifestPath, t, t);
	}
}

// `gitModule.status` is `Object.assign(fn, { summary, parse })`; vi requires
// the full intersection type, so cast through unknown to provide a stub fn.
type StatusFn = typeof gitModule.status;
function mockStatus(text: string): void {
	vi.spyOn(gitModule, "status").mockImplementation((async () => text) as unknown as StatusFn);
}

describe("findGraphHintTarget", () => {
	let tmp: TempDir;

	beforeEach(() => {
		tmp = TempDir.createSync("@omp-graph-hints-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		clearGraphCache();
		clearGraphHintCache();
		await tmp.remove();
	});

	it("resolves an exact-label node on a fresh graph and reports rationale edges", async () => {
		await writeGraph(tmp);
		mockStatus("");

		// FooClass is the target of note_doc --rationale_for--> fooclass.
		const withRationale = await findGraphHintTarget(tmp.path(), "FooClass");
		expect(withRationale).not.toBeNull();
		expect(withRationale?.node.id).toBe("fooclass");
		expect(withRationale?.hasRationaleEdges).toBe(true);

		// methodB has calls/method/semantic edges but no rationale_for/cites.
		const withoutRationale = await findGraphHintTarget(tmp.path(), "methodB");
		expect(withoutRationale).not.toBeNull();
		expect(withoutRationale?.hasRationaleEdges).toBe(false);
	});

	it("returns null when the graph is stale relative to uncommitted code edits", async () => {
		const manifestMtime = Date.now() - 60_000;
		await writeGraph(tmp, manifestMtime);
		const changed = path.join(tmp.path(), "src", "foo.ts");
		await Bun.write(changed, "// edited\n");
		mockStatus(" M src/foo.ts\n");

		expect(await findGraphHintTarget(tmp.path(), "FooClass")).toBeNull();
	});

	it("returns null when graphify-out/graph.json is absent", async () => {
		mockStatus("");
		expect(await findGraphHintTarget(tmp.path(), "FooClass")).toBeNull();
	});

	it("returns null for a symbol with no exact-label node", async () => {
		await writeGraph(tmp);
		mockStatus("");
		expect(await findGraphHintTarget(tmp.path(), "NoSuchSymbol")).toBeNull();
	});
});

describe("formatGraphHint", () => {
	it("emits a copy-pasteable invocation, escaping quotes and scoping kinds", () => {
		expect(formatGraphHint("FooClass")).toBe("lsp graph(focal: 'FooClass')");
		expect(formatGraphHint("FooClass", "call")).toBe("lsp graph(focal: 'FooClass', kinds: ['call'])");
		expect(formatGraphHint("it's")).toBe("lsp graph(focal: 'it\\'s')");
	});
});
