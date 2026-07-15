/**
 * Tests for the pure `findCallSitesWithArg` module (Phase 2 of A9).
 * Each `it` defends one observable contract on the public result shape;
 * no mock.module, no internal-call assertions, no tautologies.
 *
 * Fixtures are real on-disk TS workspaces under per-test mkdtemp dirs so
 * the TS compiler's host actually populates `parsed.fileNames` and the
 * checker resolves cross-file imports.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { _clearProgramCacheForTests, findCallSitesWithArg } from "../../src/lsp/call-sites-with-arg";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cswa-"));
	_clearProgramCacheForTests();
});

afterEach(async () => {
	_clearProgramCacheForTests();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeFile(rel: string, body: string): Promise<string> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
	return abs;
}

async function writeTsconfig(rel = "tsconfig.json", overrides: Record<string, unknown> = {}): Promise<string> {
	return writeFile(
		rel,
		JSON.stringify({
			compilerOptions: {
				target: "ES2020",
				module: "CommonJS",
				strict: false,
				noEmit: true,
				moduleResolution: "node",
			},
			include: ["src/**/*.ts"],
			...overrides,
		}),
	);
}

describe("findCallSitesWithArg — top-level targets", () => {
	it("resolves a top-level function and classifies a string-literal arg", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function fetchPath(p: string): void {}\n");
		await writeFile(
			"src/use.ts",
			"import { fetchPath } from './lib';\nexport function f() { fetchPath('/users'); }\n",
		);
		const r = await findCallSitesWithArg(cwd, { name: "fetchPath", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.totalCalls).toBe(1);
		expect(r.hits.length).toBe(1);
		expect(r.hits[0]!.kind).toBe("literal");
		expect(r.hits[0]!.value).toBe("/users");
		expect(r.hits[0]!.argText).toBe("'/users'");
		expect(r.declarationLocation?.file).toBe("src/lib.ts");
	});

	it("resolves a top-level arrow assigned to const", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export const send = (msg: string) => { void msg; };\n");
		await writeFile("src/use.ts", "import { send } from './lib';\nexport function f() { send('hello'); }\n");
		const r = await findCallSitesWithArg(cwd, { name: "send", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.hits).toHaveLength(1);
		expect(r.hits[0]!.kind).toBe("literal");
		expect(r.hits[0]!.value).toBe("hello");
	});
});

describe("findCallSitesWithArg — class method targets", () => {
	it("resolves Class.method via last-dot split", async () => {
		await writeTsconfig();
		await writeFile("src/svc.ts", "export class Svc { send(channel: string): void { void channel; } }\n");
		await writeFile(
			"src/use.ts",
			"import { Svc } from './svc';\nexport function go(s: Svc) { s.send('a'); s.send('b'); }\n",
		);
		const r = await findCallSitesWithArg(cwd, { name: "Svc.send", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.hits.length).toBe(2);
		expect(r.hits.map(h => h.value).sort()).toEqual(["a", "b"]);
		expect(r.hits.every(h => h.kind === "literal")).toBe(true);
	});
});

describe("findCallSitesWithArg — argument classification", () => {
	it("classifies a const-bound literal as named-constant", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function fetchUrl(u: string): void {}\n");
		await writeFile(
			"src/use.ts",
			"import { fetchUrl } from './lib';\nconst URL = 'https://example.com';\nexport function f() { fetchUrl(URL); }\n",
		);
		const r = await findCallSitesWithArg(cwd, { name: "fetchUrl", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.hits).toHaveLength(1);
		expect(r.hits[0]!.kind).toBe("named-constant");
		expect(r.hits[0]!.value).toBe("https://example.com");
	});

	it("classifies a non-literal expression as dynamic", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function fetchUrl(u: string): void {}\n");
		await writeFile(
			"src/use.ts",
			"import { fetchUrl } from './lib';\nfunction buildUrl(): string { return 'x'; }\nexport function f() { fetchUrl(buildUrl()); }\n",
		);
		const r = await findCallSitesWithArg(cwd, { name: "fetchUrl", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.hits).toHaveLength(1);
		expect(r.hits[0]!.kind).toBe("dynamic");
		expect(r.hits[0]!.value).toBeNull();
	});

	it("records missing when caller passes 0 args at argIndex 0", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function set(a?: string, b?: string): void {}\n");
		await writeFile("src/use.ts", "import { set } from './lib';\nexport function f() { set(); }\n");
		const r = await findCallSitesWithArg(cwd, { name: "set", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.hits).toHaveLength(1);
		expect(r.hits[0]!.kind).toBe("missing");
		expect(r.hits[0]!.value).toBeNull();
		expect(r.hits[0]!.argText).toBe("<missing>");
	});

	it("unwraps `as` casts before classifying", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function fetchUrl(u: string): void {}\n");
		await writeFile(
			"src/use.ts",
			"import { fetchUrl } from './lib';\nconst raw: unknown = 'https://x';\nexport function f() { fetchUrl(raw as string); }\n",
		);
		const r = await findCallSitesWithArg(cwd, { name: "fetchUrl", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.hits).toHaveLength(1);
		// `raw` is a const string-literal initializer → named-constant after unwrap.
		expect(r.hits[0]!.kind).toBe("named-constant");
		expect(r.hits[0]!.value).toBe("https://x");
	});
});

describe("findCallSitesWithArg — valueFilter", () => {
	it("restricts hits to matching literal values and sets filtered=true", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function flag(name: string, on: boolean): void {}\n");
		await writeFile(
			"src/use.ts",
			"import { flag } from './lib';\nexport function f() { flag('a', true); flag('b', false); flag('c', true); }\n",
		);
		const r = await findCallSitesWithArg(cwd, {
			name: "flag",
			argIndex: 1,
			valueFilter: "true",
		});
		expect(r.error).toBeNull();
		expect(r.totalCalls).toBe(3);
		expect(r.hits).toHaveLength(2);
		expect(r.filtered).toBe(true);
		expect(r.hits.every(h => h.value === "true")).toBe(true);
	});

	it("returns empty hits + filtered=true when valueFilter excludes dynamic-only callers", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function fetchUrl(u: string): void {}\n");
		await writeFile(
			"src/use.ts",
			"import { fetchUrl } from './lib';\nfunction build(): string { return 'x'; }\nexport function f() { fetchUrl(build()); fetchUrl(build()); }\n",
		);
		const r = await findCallSitesWithArg(cwd, {
			name: "fetchUrl",
			argIndex: 0,
			valueFilter: "https://x",
		});
		expect(r.error).toBeNull();
		expect(r.totalCalls).toBe(2);
		expect(r.hits).toHaveLength(0);
		expect(r.filtered).toBe(true);
	});
});

describe("findCallSitesWithArg — path filter", () => {
	it("narrows results to a subdirectory", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function fetchUrl(u: string): void {}\n");
		await writeFile(
			"src/a/use.ts",
			"import { fetchUrl } from '../lib';\nexport function f() { fetchUrl('/in-a'); }\n",
		);
		await writeFile(
			"src/b/use.ts",
			"import { fetchUrl } from '../lib';\nexport function g() { fetchUrl('/in-b'); }\n",
		);
		const r = await findCallSitesWithArg(cwd, {
			name: "fetchUrl",
			argIndex: 0,
			path: "src/a",
		});
		expect(r.error).toBeNull();
		expect(r.totalCalls).toBe(1);
		expect(r.hits).toHaveLength(1);
		expect(r.hits[0]!.value).toBe("/in-a");
	});
});

describe("findCallSitesWithArg — error paths", () => {
	it("returns ambiguity error listing candidates when multiple top-level decls match", async () => {
		await writeTsconfig();
		await writeFile("src/a.ts", "export function dup(x: string): void {}\n");
		await writeFile("src/b.ts", "export function dup(x: string): void {}\n");
		const r = await findCallSitesWithArg(cwd, { name: "dup", argIndex: 0 });
		expect(r.error).not.toBeNull();
		expect(r.error).toMatch(/ambiguous target 'dup'/);
		expect(r.error).toMatch(/src\/a\.ts:1/);
		expect(r.error).toMatch(/src\/b\.ts:1/);
		expect(r.declarationLocation).toBeNull();
	});

	it("returns 'target not found' error when no matching declaration exists", async () => {
		await writeTsconfig();
		await writeFile("src/empty.ts", "export const x = 1;\n");
		const r = await findCallSitesWithArg(cwd, { name: "doesNotExist", argIndex: 0 });
		expect(r.error).not.toBeNull();
		expect(r.error).toMatch(/target not found/);
		expect(r.hits).toHaveLength(0);
	});

	it("returns a graceful error when no tsconfig is discoverable", async () => {
		await writeFile("src/use.ts", "export function f() {}\n");
		const r = await findCallSitesWithArg(cwd, { name: "f", argIndex: 0 });
		expect(r.error).toBe("no tsconfig.json discoverable from workspace root");
		expect(r.hits).toHaveLength(0);
	});
});

describe("findCallSitesWithArg — tsconfig override", () => {
	it("honors opts.tsconfig over auto-discovery (two tsconfigs in workspace)", async () => {
		// Default tsconfig only includes src/main; override-only tsconfig includes src/aux.
		await writeFile(
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: { target: "ES2020", module: "CommonJS", strict: false, noEmit: true },
				include: ["src/main/**/*.ts"],
			}),
		);
		await writeFile(
			"tsconfig.aux.json",
			JSON.stringify({
				compilerOptions: { target: "ES2020", module: "CommonJS", strict: false, noEmit: true },
				include: ["src/aux/**/*.ts"],
			}),
		);
		await writeFile("src/main/lib.ts", "export function fetchUrl(u: string): void {}\n");
		await writeFile("src/aux/lib.ts", "export function auxOnly(u: string): void {}\n");
		await writeFile("src/aux/use.ts", "import { auxOnly } from './lib';\nexport function f() { auxOnly('aux'); }\n");

		// Without override: auxOnly is not in the default program → not found.
		const fail = await findCallSitesWithArg(cwd, { name: "auxOnly", argIndex: 0 });
		expect(fail.error).toMatch(/target not found/);

		// With override pointed at the aux tsconfig: resolved.
		const r = await findCallSitesWithArg(cwd, {
			name: "auxOnly",
			argIndex: 0,
			tsconfig: "tsconfig.aux.json",
		});
		expect(r.error).toBeNull();
		expect(r.hits).toHaveLength(1);
		expect(r.hits[0]!.value).toBe("aux");
	});
});

describe("findCallSitesWithArg — multi-file callers + tsconfig include scope", () => {
	it("returns one hit per caller across multiple files (totalCalls = files)", async () => {
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function ping(s: string): void {}\n");
		await writeFile("src/a.ts", "import { ping } from './lib';\nexport function a() { ping('a'); }\n");
		await writeFile("src/b.ts", "import { ping } from './lib';\nexport function b() { ping('b'); }\n");
		await writeFile("src/c.ts", "import { ping } from './lib';\nexport function c() { ping('c'); }\n");
		const r = await findCallSitesWithArg(cwd, { name: "ping", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.totalCalls).toBe(3);
		expect(r.hits).toHaveLength(3);
		expect(r.hits.map(h => h.value).sort()).toEqual(["a", "b", "c"]);
		const files = new Set(r.hits.map(h => h.file));
		expect(files.size).toBe(3);
	});

	it("scopes the program to tsconfig include and ignores files outside it", async () => {
		// Default include is src/**/*.ts only; a caller outside src must not contribute.
		await writeTsconfig();
		await writeFile("src/lib.ts", "export function ping(s: string): void {}\n");
		await writeFile("src/in.ts", "import { ping } from './lib';\nexport function f() { ping('in'); }\n");
		await writeFile("other/out.ts", "import { ping } from '../src/lib';\nexport function g() { ping('out'); }\n");
		const r = await findCallSitesWithArg(cwd, { name: "ping", argIndex: 0 });
		expect(r.error).toBeNull();
		expect(r.totalCalls).toBe(1);
		expect(r.hits).toHaveLength(1);
		expect(r.hits[0]!.value).toBe("in");
	});
});
