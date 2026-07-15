import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findNearestBuildFile } from "@oh-my-pi/pi-coding-agent/lsp/protocol/gradle/find-build-file";

let root: string;

async function write(rel: string, content = ""): Promise<string> {
	const abs = path.join(root, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, content);
	return abs;
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gradle-find-"));
});

afterEach(async () => {
	if (root) await fs.rm(root, { recursive: true, force: true });
});

describe("findNearestBuildFile", () => {
	it("finds build.gradle in the same dir as the source", async () => {
		const buildFile = await write("app/build.gradle");
		const source = await write("app/src/main/java/Foo.java", "// stub\n");
		const result = await findNearestBuildFile(source, root);
		expect(result).toBe(buildFile);
	});

	it("finds build.gradle.kts in the same dir as the source", async () => {
		const buildFile = await write("lib/build.gradle.kts");
		const source = await write("lib/Bar.kt", "// stub\n");
		const result = await findNearestBuildFile(source, root);
		expect(result).toBe(buildFile);
	});

	it("walks up two directories to find build.gradle", async () => {
		const buildFile = await write("module/build.gradle");
		const source = await write("module/src/main/kotlin/Baz.kt", "// stub\n");
		const result = await findNearestBuildFile(source, root);
		expect(result).toBe(buildFile);
	});

	it("stops at settingsRoot when no build file exists between source and root", async () => {
		const source = await write("foo/bar/Q.kt", "// stub\n");
		const result = await findNearestBuildFile(source, root);
		expect(result).toBeNull();
	});

	it("stops at filesystem root when settingsRoot is null and no build file exists", async () => {
		const source = await write("only/source.kt", "// stub\n");
		const result = await findNearestBuildFile(source, null);
		expect(result).toBeNull();
	});

	it("returns null when neither build.gradle nor build.gradle.kts exists", async () => {
		const source = await write("a/b/c/d.kt", "// stub\n");
		const result = await findNearestBuildFile(source, root);
		expect(result).toBeNull();
	});

	it("prefers build.gradle over build.gradle.kts when both exist in the same dir", async () => {
		const groovy = await write("mod/build.gradle");
		await write("mod/build.gradle.kts");
		const source = await write("mod/src/X.kt", "// stub\n");
		const result = await findNearestBuildFile(source, root);
		expect(result).toBe(groovy);
	});
});
