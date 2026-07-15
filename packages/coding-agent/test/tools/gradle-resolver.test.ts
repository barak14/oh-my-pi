import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveGradleSource } from "@oh-my-pi/pi-coding-agent/lsp/protocol/gradle/resolver";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";

let cwd: string;

async function write(rel: string, body: string): Promise<string> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, body);
	return abs;
}

async function gradleScaffold(): Promise<{ appSrc: string; libSrc: string }> {
	await write("settings.gradle", `rootProject.name = "demo"\ninclude(":app")\ninclude(":lib:shared")\n`);
	await write("app/build.gradle", `// app build\n`);
	await write("lib/shared/build.gradle.kts", `// shared build\n`);
	const appSrc = await write("app/src/main/java/AppMain.java", `// app source\n`);
	const libSrc = await write("lib/shared/src/main/kotlin/SharedThing.kt", `// shared source\n`);
	return { appSrc, libSrc };
}

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gradle-resolver-"));
	clearAllForTest();
});

afterEach(async () => {
	clearAllForTest();
	if (cwd) await fs.rm(cwd, { recursive: true, force: true });
});

describe("resolveGradleSource", () => {
	it("resolves a source under a declared module to that module", async () => {
		const { appSrc } = await gradleScaffold();
		await write("Android.bp", ``);
		const r = await resolveGradleSource(cwd, appSrc);
		expect(r.module?.name).toBe(":app");
		expect(r.module?.declared).toBe(true);
		expect(r.module?.projectDir).toBe(path.join(cwd, "app"));
		expect(r.module?.buildFile).toBe(path.join(cwd, "app/build.gradle"));
		expect(r.bpConsumers).toEqual([]);
	});

	it("resolves a deeply-nested declared module via colon path", async () => {
		const { libSrc } = await gradleScaffold();
		await write("Android.bp", ``);
		const r = await resolveGradleSource(cwd, libSrc);
		expect(r.module?.name).toBe(":lib:shared");
		expect(r.module?.projectDir).toBe(path.join(cwd, "lib", "shared"));
	});

	it("synthesizes an undeclared module when source has a build.gradle ancestor but no include()", async () => {
		await write("settings.gradle", `include(":other")\n`);
		await write("other/build.gradle", `// other\n`);
		await write("standalone/build.gradle", `// standalone\n`);
		const src = await write("standalone/src/main/java/X.java", `// stub\n`);
		await write("Android.bp", ``);
		const r = await resolveGradleSource(cwd, src);
		expect(r.module?.declared).toBe(false);
		expect(r.module?.name).toBe("standalone");
		expect(r.module?.buildFile).toBe(path.join(cwd, "standalone/build.gradle"));
	});

	it("returns module=null when source has no Gradle module ancestor at all", async () => {
		await write("settings.gradle", `include(":app")\n`);
		await write("app/build.gradle", `// app\n`);
		const src = await write("orphan/src/Y.java", `// stub\n`);
		await write("Android.bp", ``);
		const r = await resolveGradleSource(cwd, src);
		expect(r.module).toBeNull();
		expect(r.bpConsumers).toEqual([]);
	});

	it("aggregates bp consumers whose srcs literally cover the source path", async () => {
		const { appSrc } = await gradleScaffold();
		await write(
			"Android.bp",
			`cc_library_static {\n` +
				`	name: "libAppGlue",\n` +
				`	srcs: ["app/src/main/java/AppMain.java"],\n` +
				`}\n` +
				`cc_library_static {\n` +
				`	name: "libUnrelated",\n` +
				`	srcs: ["other/Other.java"],\n` +
				`}\n`,
		);
		const r = await resolveGradleSource(cwd, appSrc);
		expect(r.bpConsumers).toEqual(["libAppGlue"]);
	});

	it("returns empty bpConsumers when no bp module references the source", async () => {
		const { appSrc } = await gradleScaffold();
		await write(
			"Android.bp",
			`cc_library_static {\n` + `	name: "libIrrelevant",\n` + `	srcs: ["other/Z.cpp"],\n` + `}\n`,
		);
		const r = await resolveGradleSource(cwd, appSrc);
		expect(r.module?.name).toBe(":app");
		expect(r.bpConsumers).toEqual([]);
	});

	it("aggregates multiple bp consumers across multiple bp files", async () => {
		const { appSrc } = await gradleScaffold();
		await write(
			"Android.bp",
			`cc_library_static {\n` + `	name: "libA",\n` + `	srcs: ["app/src/main/java/AppMain.java"],\n` + `}\n`,
		);
		await write(
			"vendor/Android.bp",
			`cc_library_static {\n` +
				`	name: "libB",\n` +
				`	srcs: ["app/src/main/java/AppMain.java"],\n` +
				`}\n` +
				`cc_library_static {\n` +
				`	name: "libC",\n` +
				`	srcs: ["app/src/main/java/AppMain.java"],\n` +
				`}\n`,
		);
		const r = await resolveGradleSource(cwd, appSrc);
		expect(r.bpConsumers).toEqual(["libA", "libB", "libC"]);
	});

	it("normalizes leading ./ in the source path before matching", async () => {
		const { appSrc: _ } = await gradleScaffold();
		void _;
		await write("Android.bp", ``);
		const r = await resolveGradleSource(cwd, "./app/src/main/java/AppMain.java");
		expect(r.module?.name).toBe(":app");
		expect(r.sourcePath).toBe(path.join(cwd, "app/src/main/java/AppMain.java"));
	});

	it("normalizes .. segments in the source path", async () => {
		await gradleScaffold();
		await write("Android.bp", ``);
		const r = await resolveGradleSource(cwd, "app/src/main/java/../java/AppMain.java");
		expect(r.module?.name).toBe(":app");
		expect(r.sourcePath).toBe(path.join(cwd, "app/src/main/java/AppMain.java"));
	});
});
