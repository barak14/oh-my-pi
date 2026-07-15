import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { findChangedSymbols, resolveBase } from "@oh-my-pi/pi-coding-agent/lsp/changed-symbols";
import { TempDir } from "@oh-my-pi/pi-utils";

async function git(cwd: string, args: readonly string[]): Promise<{ exitCode: number; stdout: string }> {
	const proc = Bun.spawn({
		cmd: ["git", ...args],
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		},
	});
	const stdout = await new Response(proc.stdout).text();
	await new Response(proc.stderr).text();
	const exitCode = await proc.exited;
	return { exitCode, stdout };
}

async function writeFile(root: string, rel: string, body: string): Promise<void> {
	await Bun.write(path.join(root, rel), body);
}

async function commit(root: string, message: string): Promise<void> {
	let r = await git(root, ["add", "-A"]);
	expect(r.exitCode).toBe(0);
	r = await git(root, ["commit", "-q", "-m", message]);
	expect(r.exitCode).toBe(0);
}

async function makeRepo(): Promise<TempDir> {
	const tmp = TempDir.createSync("@omp-changed-syms-");
	const root = tmp.path();
	const r = await git(root, ["init", "-q", "-b", "main"]);
	expect(r.exitCode).toBe(0);
	await git(root, ["config", "user.email", "t@example.com"]);
	await git(root, ["config", "user.name", "Test"]);
	await git(root, ["config", "commit.gpgsign", "false"]);
	await writeFile(
		root,
		"tsconfig.json",
		JSON.stringify({
			compilerOptions: { target: "ES2020", module: "CommonJS", strict: false, noEmit: true },
			include: ["src/**/*.ts"],
		}),
	);
	return tmp;
}

const noLsp = async () => [];

describe("resolveBase", () => {
	it("returns the user-provided override unchanged", async () => {
		const base = await resolveBase("/tmp", "feature/x");
		expect(base).toBe("feature/x");
	});

	it("falls back to `main` when origin/main and merge-base both fail", async () => {
		const tmp = await makeRepo();
		try {
			await writeFile(tmp.path(), "src/a.ts", "export function f() {}\n");
			await commit(tmp.path(), "init");
			const base = await resolveBase(tmp.path());
			// `origin/main` does not exist in a fresh local repo, but `main` does.
			expect(base).toBe("main");
		} finally {
			await tmp.remove();
		}
	});
});

describe("findChangedSymbols", () => {
	let tmp: TempDir;

	beforeEach(async () => {
		tmp = await makeRepo();
	});

	afterEach(async () => {
		await tmp.remove();
	});

	it("reports zero symbols when the branch matches the base", async () => {
		await writeFile(tmp.path(), "src/a.ts", "export function f(): number { return 1; }\n");
		await commit(tmp.path(), "init");
		const out = await findChangedSymbols(tmp.path(), { base: "main", getReferences: noLsp });
		expect(out.error).toBeNull();
		expect(out.symbols).toEqual([]);
	});

	it("flags a function whose body changed", async () => {
		await writeFile(tmp.path(), "src/a.ts", "export function f(): number { return 1; }\n");
		await commit(tmp.path(), "init");
		await git(tmp.path(), ["checkout", "-q", "-b", "feature"]);
		await writeFile(tmp.path(), "src/a.ts", "export function f(): number { return 42; }\n");
		await commit(tmp.path(), "change f");
		const out = await findChangedSymbols(tmp.path(), { base: "main", getReferences: noLsp });
		expect(out.symbols).toHaveLength(1);
		expect(out.symbols[0]!.name).toBe("f");
		expect(out.symbols[0]!.kind).toBe("function");
		expect(out.symbols[0]!.file).toBe("src/a.ts");
	});

	it("flags a class method whose body changed", async () => {
		await writeFile(
			tmp.path(),
			"src/a.ts",
			"export class S {\n  bar(): number { return 1; }\n  baz(): number { return 2; }\n}\n",
		);
		await commit(tmp.path(), "init");
		await git(tmp.path(), ["checkout", "-q", "-b", "feature"]);
		await writeFile(
			tmp.path(),
			"src/a.ts",
			"export class S {\n  bar(): number { return 99; }\n  baz(): number { return 2; }\n}\n",
		);
		await commit(tmp.path(), "tweak bar");
		const out = await findChangedSymbols(tmp.path(), { base: "main", getReferences: noLsp });
		expect(out.symbols).toHaveLength(1);
		expect(out.symbols[0]!.name).toBe("S.bar");
		expect(out.symbols[0]!.kind).toBe("method");
	});

	it("reports out-of-scope changes (non-TS files)", async () => {
		await writeFile(tmp.path(), "README.md", "# hello\n");
		await writeFile(tmp.path(), "src/a.ts", "export function f(): number { return 1; }\n");
		await commit(tmp.path(), "init");
		await git(tmp.path(), ["checkout", "-q", "-b", "feature"]);
		await writeFile(tmp.path(), "README.md", "# hello world\n");
		await commit(tmp.path(), "docs");
		const out = await findChangedSymbols(tmp.path(), { base: "main", getReferences: noLsp });
		expect(out.symbols).toHaveLength(0);
		expect(out.outOfScopeFiles).toContain("README.md");
	});

	it("attaches the caller union from the reference resolver", async () => {
		await writeFile(
			tmp.path(),
			"src/lib.ts",
			"export function add(a: number, b: number): number { return a + b; }\n",
		);
		await commit(tmp.path(), "init");
		await git(tmp.path(), ["checkout", "-q", "-b", "feature"]);
		await writeFile(
			tmp.path(),
			"src/lib.ts",
			"export function add(a: number, b: number): number { return a + b + 1; }\n",
		);
		await commit(tmp.path(), "change add");
		const fakeGetRefs = async () => [{ file: "src/main.ts", line: 2 }];
		const out = await findChangedSymbols(tmp.path(), { base: "main", getReferences: fakeGetRefs });
		expect(out.symbols).toHaveLength(1);
		expect(out.symbols[0]!.callers).toEqual([{ file: "src/main.ts", line: 2 }]);
	});

	it("returns an explicit error when the git base is unknown", async () => {
		await writeFile(tmp.path(), "src/a.ts", "export function f(): number { return 1; }\n");
		await commit(tmp.path(), "init");
		const out = await findChangedSymbols(tmp.path(), { base: "no-such-ref", getReferences: noLsp });
		expect(out.error).toMatch(/git diff/);
	});
});
