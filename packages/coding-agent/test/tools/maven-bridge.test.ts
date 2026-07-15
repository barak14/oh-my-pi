import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";
import { buildMavenBridge } from "@oh-my-pi/pi-coding-agent/lsp/protocol/maven/bridge";
import { consumersOf, coordOf, declaredCoordsOf } from "@oh-my-pi/pi-coding-agent/lsp/protocol/maven/lookups";

let root: string;

async function write(rel: string, content: string): Promise<void> {
	const abs = path.join(root, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, content);
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-maven-bridge-"));
});

afterEach(async () => {
	clearAllForTest();
	await fs.rm(root, { recursive: true, force: true });
});

describe("buildMavenBridge", () => {
	it("walks one app + one library with neighbour build.gradle*", async () => {
		await write(
			"vendor/quest/about/Android.bp",
			`gradle_android_app {
				name: "QuestAbout",
				gradle_libs: ["CommonUI"],
			}
			`,
		);
		await write(
			"vendor/quest/about/build.gradle.kts",
			`dependencies {
				implementation("androidx.core:core-ktx:1.12.0")
			}
			`,
		);
		await write(
			"vendor/quest/common-ui/Android.bp",
			`gradle_android_library {
				name: "CommonUI",
				gradle_maven_coord: "com.quest.android:common-ui:1.4.0",
			}
			`,
		);
		await write(
			"vendor/quest/common-ui/build.gradle.kts",
			`dependencies {
				api("androidx.appcompat:appcompat:1.6.1")
			}
			`,
		);

		const bridge = await buildMavenBridge(root);

		expect(bridge.produced.get("CommonUI")).toEqual({
			group: "com.quest.android",
			artifact: "common-ui",
			version: "1.4.0",
		});
		expect(bridge.declared.get("QuestAbout")?.[0]?.coord.artifact).toBe("core-ktx");
		expect(bridge.declared.get("CommonUI")?.[0]?.coord.artifact).toBe("appcompat");
	});

	it("indexes multiple apps and multiple libraries side-by-side", async () => {
		await write("apps/a/Android.bp", `gradle_android_app { name: "AppA", gradle_libs: ["LibA", "LibB"] }\n`);
		await write("apps/a/build.gradle", `dependencies {\n\timplementation "g:a-dep:1"\n}\n`);
		await write("apps/b/Android.bp", `gradle_android_app { name: "AppB", gradle_libs: ["LibB"] }\n`);
		await write("apps/b/build.gradle", `dependencies {\n\timplementation "g:b-dep:1"\n}\n`);
		await write("libs/a/Android.bp", `gradle_android_library { name: "LibA", gradle_maven_coord: "g:lib-a:1" }\n`);
		await write("libs/a/build.gradle", `dependencies {}\n`);
		await write("libs/b/Android.bp", `gradle_android_library { name: "LibB", gradle_maven_coord: "g:lib-b:1" }\n`);
		await write("libs/b/build.gradle", `dependencies {}\n`);

		const bridge = await buildMavenBridge(root);
		expect([...bridge.produced.keys()].sort()).toEqual(["LibA", "LibB"]);
		expect([...bridge.declared.keys()].sort()).toEqual(["AppA", "AppB"]);
	});

	it("warns when a gradle module has no neighbouring build.gradle*", async () => {
		await write("x/Android.bp", `gradle_android_app { name: "Lonely" }\n`);
		const bridge = await buildMavenBridge(root);
		expect(bridge.declared.has("Lonely")).toBe(false);
		const lonelyDiag = bridge.diagnostics.find(d => d.message.includes("Lonely"));
		expect(lonelyDiag?.severity).toBe("warn");
		expect(lonelyDiag?.message).toContain("no neighbouring build.gradle");
	});

	it("walks up at most 2 dirs to find a build.gradle*", async () => {
		// Android.bp at vendor/q/sub/deeper/Android.bp; build.gradle at vendor/q/sub/build.gradle (2 dirs up).
		await write("vendor/q/sub/deeper/Android.bp", `gradle_android_app { name: "Deep" }\n`);
		await write("vendor/q/sub/build.gradle", `dependencies {\n\timplementation "g:found-up-2:1"\n}\n`);
		const bridge = await buildMavenBridge(root);
		expect(bridge.declared.get("Deep")?.[0]?.coord.artifact).toBe("found-up-2");
	});

	it("emits a warn diagnostic for a library without an emitted coord", async () => {
		await write("libs/x/Android.bp", `gradle_android_library { name: "NoCoord" }\n`);
		await write("libs/x/build.gradle", `dependencies {}\n`);

		const bridge = await buildMavenBridge(root);
		expect(bridge.produced.get("NoCoord")).toEqual({ group: "", artifact: "NoCoord", version: null });
		const warn = bridge.diagnostics.find(d => d.message.includes("NoCoord") && d.message.includes("falling back"));
		expect(warn?.severity).toBe("warn");
	});

	it("consumersOf returns apps that declare a dep on the given library (by GAV)", async () => {
		await write("app1/Android.bp", `gradle_android_app { name: "App1" }\n`);
		await write("app1/build.gradle", `dependencies {\n\timplementation "com.quest:common-ui:1.0"\n}\n`);
		await write("app2/Android.bp", `gradle_android_app { name: "App2" }\n`);
		await write(
			"app2/build.gradle",
			`dependencies {\n\timplementation "com.quest:common-ui:1.0"\n\timplementation "other:thing:9"\n}\n`,
		);
		await write("app3/Android.bp", `gradle_android_app { name: "App3" }\n`);
		await write("app3/build.gradle", `dependencies {\n\timplementation "unrelated:dep:1"\n}\n`);
		await write(
			"libs/cu/Android.bp",
			`gradle_android_library { name: "CommonUI", gradle_maven_coord: "com.quest:common-ui:1.0" }\n`,
		);
		await write("libs/cu/build.gradle", `dependencies {}\n`);

		const bridge = await buildMavenBridge(root);
		expect(consumersOf(bridge, "CommonUI")).toEqual(["App1", "App2"]);
	});

	it("consumersOf falls back to bare module-name match when coord is unresolved", async () => {
		await write("app/Android.bp", `gradle_android_app { name: "App" }\n`);
		await write("app/build.gradle", `dependencies {\n\timplementation "anything:NoCoordLib:1.0"\n}\n`);
		await write("libs/nc/Android.bp", `gradle_android_library { name: "NoCoordLib" }\n`);
		await write("libs/nc/build.gradle", `dependencies {}\n`);

		const bridge = await buildMavenBridge(root);
		// produced.get returns the fallback coord with group="" — consumersOf
		// should switch to artifact-name matching.
		const coord = coordOf(bridge, "NoCoordLib");
		expect(coord?.group).toBe("");
		expect(coord?.artifact).toBe("NoCoordLib");
		expect(consumersOf(bridge, "NoCoordLib")).toEqual(["App"]);
	});

	it("declaredCoordsOf returns the per-app declared deps in declaration order", async () => {
		await write("app/Android.bp", `gradle_android_app { name: "App" }\n`);
		await write(
			"app/build.gradle.kts",
			`dependencies {
				implementation("a:one:1")
				api("b:two:2")
				kapt("c:three:3")
			}
			`,
		);
		const bridge = await buildMavenBridge(root);
		const decls = declaredCoordsOf(bridge, "App");
		expect(decls.map(d => d.coord.artifact)).toEqual(["one", "two", "three"]);
		expect(decls.map(d => d.configuration)).toEqual(["implementation", "api", "kapt"]);
	});

	it("returns empty arrays from lookups for unknown names", async () => {
		const bridge = await buildMavenBridge(root);
		expect(coordOf(bridge, "absent")).toBeNull();
		expect(declaredCoordsOf(bridge, "absent")).toEqual([]);
		expect(consumersOf(bridge, "absent")).toEqual([]);
	});
});
