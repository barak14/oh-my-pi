import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AospVersion,
	apiLevelToMajor,
	compdbRecipeForVersion,
	detectAospVersion,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/aosp-detect";

let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-aosp-detect-"));
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

async function writeVersionMk(rel: string, body: string): Promise<void> {
	const dir = path.join(root, rel);
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, "version_defaults.mk"), body, "utf8");
}

const PIE_VERSION_MK = `
# Android Pie
DEFAULT_PLATFORM_VERSION := PPR1
PLATFORM_VERSION.PPR1 := 9
PLATFORM_SDK_VERSION := 28
`;

const Q_VERSION_MK = `
DEFAULT_PLATFORM_VERSION := QQ1
PLATFORM_VERSION.QQ1 := 10
PLATFORM_SDK_VERSION := 29
`;

const R_VERSION_MK = `
# Android R
PLATFORM_SDK_VERSION := 30
`;

const ANDROID_14_VERSION_MK = `
PLATFORM_VERSION_LAST_STABLE := 14
PLATFORM_SDK_VERSION := 34
`;

const ANDROID_15_VERSION_MK = `
PLATFORM_VERSION_LAST_STABLE := 15
PLATFORM_SDK_VERSION := 35
`;

describe("detectAospVersion", () => {
	it("detects Pie (API 28) from build/core/version_defaults.mk", async () => {
		await writeVersionMk("build/core", PIE_VERSION_MK);
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBe(28);
		expect(v.major).toBe(9);
		expect(v.supportsSoongGenCompdb).toBe(false);
		expect(v.sourcePath?.replace(/\\/g, "/")).toContain("build/core/version_defaults.mk");
	});

	it("detects Android 10 (API 29) from build/make/core/version_defaults.mk", async () => {
		await writeVersionMk("build/make/core", Q_VERSION_MK);
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBe(29);
		expect(v.major).toBe(10);
		expect(v.supportsSoongGenCompdb).toBe(true);
		expect(v.sourcePath?.replace(/\\/g, "/")).toContain("build/make/core/version_defaults.mk");
	});

	it("detects Android 14 (API 34) on a modern tree", async () => {
		await writeVersionMk("build/make/core", ANDROID_14_VERSION_MK);
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBe(34);
		expect(v.major).toBe(14);
		expect(v.supportsSoongGenCompdb).toBe(true);
	});

	it("detects Android 15 (API 35) on a modern tree", async () => {
		await writeVersionMk("build/make/core", ANDROID_15_VERSION_MK);
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBe(35);
		expect(v.major).toBe(15);
		expect(v.supportsSoongGenCompdb).toBe(true);
	});

	it("prefers build/make/core over build/core when both exist", async () => {
		await writeVersionMk("build/core", PIE_VERSION_MK); // 28
		await writeVersionMk("build/make/core", R_VERSION_MK); // 30
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBe(30);
		expect(v.sourcePath?.replace(/\\/g, "/")).toContain("build/make/core/version_defaults.mk");
	});

	it("returns an unknown version when no version_defaults.mk is present", async () => {
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBeNull();
		expect(v.major).toBeNull();
		expect(v.supportsSoongGenCompdb).toBe(false);
		expect(v.sourcePath).toBeNull();
	});

	it("ignores commented-out PLATFORM_SDK_VERSION assignments", async () => {
		await writeVersionMk(
			"build/core",
			"# PLATFORM_SDK_VERSION := 99 (historical, ignore)\nPLATFORM_SDK_VERSION := 28\n",
		);
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBe(28);
	});

	it("returns unknown when version_defaults.mk lacks PLATFORM_SDK_VERSION (malformed)", async () => {
		await writeVersionMk("build/make/core", "# nothing useful here\nFOO := bar\n");
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBeNull();
		expect(v.sourcePath).toBeNull();
	});

	it("falls back to build/core when build/make/core lacks PLATFORM_SDK_VERSION", async () => {
		await writeVersionMk("build/make/core", "# nothing useful\n");
		await writeVersionMk("build/core", PIE_VERSION_MK);
		const v = await detectAospVersion(root);
		expect(v.apiLevel).toBe(28);
		expect(v.sourcePath?.replace(/\\/g, "/")).toContain("build/core/version_defaults.mk");
	});
});

describe("apiLevelToMajor", () => {
	const cases: ReadonlyArray<readonly [number, number | null]> = [
		[28, 9],
		[29, 10],
		[30, 11],
		[31, 12],
		[32, 12],
		[33, 13],
		[34, 14],
		[35, 15],
		[26, 8],
		[21, 5],
	];
	for (const [api, major] of cases) {
		it(`maps API ${api} -> Android ${major}`, () => {
			expect(apiLevelToMajor(api)).toBe(major);
		});
	}

	it("returns null for very old / unknown levels", () => {
		expect(apiLevelToMajor(19)).toBeNull();
		expect(apiLevelToMajor(5)).toBeNull();
	});
});

describe("compdbRecipeForVersion", () => {
	const pie: AospVersion = {
		apiLevel: 28,
		major: 9,
		raw: "28",
		supportsSoongGenCompdb: false,
		sourcePath: "/tmp/pie",
	};
	const q: AospVersion = {
		apiLevel: 29,
		major: 10,
		raw: "29",
		supportsSoongGenCompdb: true,
		sourcePath: "/tmp/q",
	};
	const unknown: AospVersion = {
		apiLevel: null,
		major: null,
		raw: null,
		supportsSoongGenCompdb: false,
		sourcePath: null,
	};

	it("Android 10+ recipe uses SOONG_GEN_COMPDB", () => {
		const recipe = compdbRecipeForVersion(q);
		expect(recipe).toContain("SOONG_GEN_COMPDB=1");
		expect(recipe).not.toContain("ninja -t compdb");
	});

	it("Android 9 recipe uses ninja -t compdb fallback and does not instruct SOONG_GEN_COMPDB=1", () => {
		const recipe = compdbRecipeForVersion(pie);
		expect(recipe).toContain("prebuilts/build-tools/linux-x86/bin/ninja");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal `${TARGET_PRODUCT}` is part of the emitted shell recipe.
		expect(recipe).toContain("combined-${TARGET_PRODUCT}.ninja");
		expect(recipe).toContain("-t compdb g.cc.cc g.cc.ccNoDeps");
		expect(recipe).not.toContain("SOONG_GEN_COMPDB=1");
	});

	it("Android 9 recipe offers a showcompdb bashrc helper paralleling showcommands", () => {
		const recipe = compdbRecipeForVersion(pie);
		expect(recipe).toContain("function showcompdb()");
	});

	it("Unknown version emits both recipes with a disclaimer", () => {
		const recipe = compdbRecipeForVersion(unknown);
		expect(recipe).toContain("could not be detected");
		expect(recipe).toContain("SOONG_GEN_COMPDB=1");
		expect(recipe).toContain("ninja -f out/combined-");
	});
});
