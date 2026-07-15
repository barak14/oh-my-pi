/**
 * Tests for the TS/JS importer scanner. Exercises against a real temp
 * directory with real files because the resolver does fs.statSync /
 * fs.existsSync to mirror Node + tsserver resolution semantics.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findTsJsImporters } from "@oh-my-pi/pi-coding-agent/lsp/importer-scan";
import { TempDir } from "@oh-my-pi/pi-utils";

async function write(root: string, relPath: string, content: string): Promise<void> {
	const full = path.join(root, relPath);
	await fs.mkdir(path.dirname(full), { recursive: true });
	await Bun.write(full, content);
}

describe("findTsJsImporters", () => {
	let tempDir: TempDir;
	let root: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-importer-scan-");
		root = tempDir.path();
	});

	afterEach(() => {
		tempDir.removeSync();
	});

	it("finds a single direct importer (./util)", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		await write(root, "consumer.ts", "import { x } from './util';\n");

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root);
		expect(importers).toHaveLength(1);
		expect(path.basename(importers[0]!)).toBe("consumer.ts");
	});

	it("resolves with explicit extension (./util.ts)", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		await write(root, "consumer.ts", "import { x } from './util.ts';\n");

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root);
		expect(importers).toHaveLength(1);
	});

	it("resolves directory imports via index.ts", async () => {
		await write(root, "lib/index.ts", "export const x = 1;\n");
		await write(root, "consumer.ts", "import { x } from './lib';\n");

		const importers = await findTsJsImporters(path.join(root, "lib/index.ts"), root);
		expect(importers).toHaveLength(1);
		expect(path.basename(importers[0]!)).toBe("consumer.ts");
	});

	it("finds multiple importers across a tree", async () => {
		await write(root, "shared/util.ts", "export const x = 1;\n");
		await write(root, "a/consumer-a.ts", "import { x } from '../shared/util';\n");
		await write(root, "b/consumer-b.ts", "import { x } from '../shared/util';\n");
		await write(root, "c/unrelated.ts", "export const y = 2;\n");

		const importers = await findTsJsImporters(path.join(root, "shared/util.ts"), root);
		expect(importers).toHaveLength(2);
		const names = importers.map(p => path.basename(p)).sort();
		expect(names).toEqual(["consumer-a.ts", "consumer-b.ts"]);
	});

	it("supports require() / dynamic import / re-export forms", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		await write(root, "es-import.ts", "import { x } from './util';\n");
		await write(root, "dynamic.ts", "const m = await import('./util');\n");
		await write(root, "reexport.ts", "export * from './util';\n");
		await write(root, "cjs.ts", "const u = require('./util');\n");

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root);
		const names = importers.map(p => path.basename(p)).sort();
		expect(names).toEqual(["cjs.ts", "dynamic.ts", "es-import.ts", "reexport.ts"]);
	});

	it("does NOT match files that mention the basename outside an import", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		// File contains 'util' as a string literal but not in an import path
		await write(root, "decoy.ts", "const label = 'util in a comment';\nconst utility = 'util';\n");

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root);
		expect(importers).toHaveLength(0);
	});

	it("does NOT match files that import a SIMILARLY-named module", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		await write(root, "utility.ts", "export const y = 2;\n");
		// Imports utility.ts, not util.ts — basename 'util' matches grep but
		// resolution must reject it
		await write(root, "consumer.ts", "import { y } from './utility';\n");

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root);
		expect(importers).toHaveLength(0);
	});

	it("does NOT match bare specifiers (npm packages)", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		// A bare specifier 'util' would resolve via node_modules — not us
		await write(root, "consumer.ts", "import * as u from 'util';\n");

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root);
		expect(importers).toHaveLength(0);
	});

	it("excludes the target file from its own importer set", async () => {
		// util.ts imports something else, not itself, but contains the basename string
		await write(root, "util.ts", "export const x = 1;\nconst self = './util';\n");

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root);
		expect(importers).toHaveLength(0);
	});

	it("respects maxImporters cap", async () => {
		await write(root, "util.ts", "export const x = 1;\n");
		for (let i = 0; i < 5; i++) {
			await write(root, `consumer${i}.ts`, "import { x } from './util';\n");
		}

		const importers = await findTsJsImporters(path.join(root, "util.ts"), root, { maxImporters: 3 });
		expect(importers).toHaveLength(3);
	});

	it("returns [] for non-TS/JS targets", async () => {
		await write(root, "util.py", "x = 1\n");
		await write(root, "consumer.ts", "import { x } from './util';\n");

		const importers = await findTsJsImporters(path.join(root, "util.py"), root);
		expect(importers).toEqual([]);
	});

	it("handles basenames with regex metacharacters safely (no over-match)", async () => {
		// File named `f.x.ts` — `.` is a regex meta char; bad escape would
		// match anything where `f` is followed by any char then `x`
		await write(root, "f.x.ts", "export const v = 1;\n");
		await write(root, "fox.ts", "// fox\n");
		await write(root, "fyx.ts", "// fyx\n");
		await write(root, "consumer.ts", "import { v } from './f.x';\n");

		const importers = await findTsJsImporters(path.join(root, "f.x.ts"), root);
		expect(importers).toHaveLength(1);
		expect(path.basename(importers[0]!)).toBe("consumer.ts");
	});

	describe("workspace-package alias resolution", () => {
		async function setupPackage(root: string, pkgName: string, files: Record<string, string>): Promise<void> {
			await write(root, "pkg/package.json", JSON.stringify({ name: pkgName, main: "./src/index.ts" }));
			for (const [relPath, content] of Object.entries(files)) {
				await write(root, relPath, content);
			}
		}

		it("finds importer that imports the bare package alias when barrel re-exports target", async () => {
			await setupPackage(root, "@scope/lib", {
				"pkg/src/index.ts": `export * from "./util";\n`,
				"pkg/src/util.ts": `export const x = 1;\n`,
				"app/consumer.ts": `import { x } from "@scope/lib";\n`,
			});

			const importers = await findTsJsImporters(path.join(root, "pkg/src/util.ts"), root);
			const names = importers.map(p => path.basename(p));
			// barrel re-exports util via relative path → counted; consumer imports bare alias → counted via alias resolution
			expect(names).toContain("consumer.ts");
			expect(names).toContain("index.ts");
		});

		it("finds importer that imports via subpath alias (pkg/<rel>)", async () => {
			await setupPackage(root, "@scope/lib", {
				"pkg/src/index.ts": `export {};\n`,
				"pkg/src/util.ts": `export const x = 1;\n`,
				"app/consumer.ts": `import { x } from "@scope/lib/util";\n`,
			});

			const importers = await findTsJsImporters(path.join(root, "pkg/src/util.ts"), root);
			expect(importers).toHaveLength(1);
			expect(path.basename(importers[0]!)).toBe("consumer.ts");
		});

		it("rejects bare-alias importer when barrel does NOT re-export target", async () => {
			await setupPackage(root, "@scope/lib", {
				"pkg/src/index.ts": `export * from "./other";\n`,
				"pkg/src/util.ts": `export const x = 1;\n`,
				"pkg/src/other.ts": `export const y = 2;\n`,
				"app/consumer.ts": `import { x } from "@scope/lib";\n`,
			});

			// consumer.ts imports the bare alias but barrel re-exports `other`,
			// not `util`. util.ts must not be reported as imported.
			const importers = await findTsJsImporters(path.join(root, "pkg/src/util.ts"), root);
			expect(importers).toHaveLength(0);
		});

		it("recognizes named re-exports (export { x, y } from)", async () => {
			await setupPackage(root, "@scope/lib", {
				"pkg/src/index.ts": `export { x } from "./util";\n`,
				"pkg/src/util.ts": `export const x = 1;\n`,
				"app/consumer.ts": `import { x } from "@scope/lib";\n`,
			});

			const importers = await findTsJsImporters(path.join(root, "pkg/src/util.ts"), root);
			expect(importers.map(p => path.basename(p))).toContain("consumer.ts");
		});

		it("walks one inner-barrel hop for transitive re-exports", async () => {
			await setupPackage(root, "@scope/lib", {
				"pkg/src/index.ts": `export * from "./sub";\n`,
				"pkg/src/sub/index.ts": `export * from "./util";\n`,
				"pkg/src/sub/util.ts": `export const x = 1;\n`,
				"app/consumer.ts": `import { x } from "@scope/lib";\n`,
			});

			const importers = await findTsJsImporters(path.join(root, "pkg/src/sub/util.ts"), root);
			expect(importers.map(p => path.basename(p))).toContain("consumer.ts");
		});

		it("respects resolvePackageAliases: false (relative-only mode)", async () => {
			await setupPackage(root, "@scope/lib", {
				"pkg/src/index.ts": `export * from "./util";\n`,
				"pkg/src/util.ts": `export const x = 1;\n`,
				"app/consumer.ts": `import { x } from "@scope/lib";\n`,
			});

			const importers = await findTsJsImporters(path.join(root, "pkg/src/util.ts"), root, {
				resolvePackageAliases: false,
			});
			expect(importers.map(p => path.basename(p))).not.toContain("consumer.ts");
		});

		it("ignores package.json without a name field", async () => {
			// Some workspaces have nameless package.json files (private, internal-only).
			// These should not enable alias resolution.
			await write(root, "pkg/package.json", JSON.stringify({ private: true }));
			await write(root, "pkg/src/util.ts", `export const x = 1;\n`);
			// Importer references something that would only match via a (nonexistent) alias.
			await write(root, "app/consumer.ts", `import { x } from "@scope/lib";\n`);

			const importers = await findTsJsImporters(path.join(root, "pkg/src/util.ts"), root);
			expect(importers).toHaveLength(0);
		});
	});
});
