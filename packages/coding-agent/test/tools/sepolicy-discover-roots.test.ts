import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { discoverSepolicyRoots } from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/discover-roots";

let root: string;

async function mkdir(rel: string): Promise<void> {
	await fs.mkdir(path.join(root, rel), { recursive: true });
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sepolicy-discover-"));
});

afterEach(async () => {
	if (root) await fs.rm(root, { recursive: true, force: true });
});

describe("discoverSepolicyRoots", () => {
	it("returns [] when the AOSP root does not exist", async () => {
		const missing = path.join(root, "no-such-aosp-tree");
		const result = await discoverSepolicyRoots(missing);
		expect(result).toEqual([]);
	});

	it("returns [] when the AOSP root exists but has no sepolicy directories", async () => {
		const result = await discoverSepolicyRoots(root);
		expect(result).toEqual([]);
	});

	it("returns just system/sepolicy when only the canonical layout is present", async () => {
		await mkdir("system/sepolicy/public");
		await mkdir("system/sepolicy/private");

		const result = await discoverSepolicyRoots(root);
		expect(result).toEqual([path.join(root, "system", "sepolicy")]);
	});

	it("expands device/<vendor>/<product>/sepolicy two levels deep", async () => {
		await mkdir("system/sepolicy");
		await mkdir("device/google/coral/sepolicy");
		await mkdir("device/google/sunfish/sepolicy");
		await mkdir("device/qcom/sm8250/sepolicy");

		const result = await discoverSepolicyRoots(root);

		expect(result).toEqual([
			path.join(root, "system", "sepolicy"),
			path.join(root, "device", "google", "coral", "sepolicy"),
			path.join(root, "device", "google", "sunfish", "sepolicy"),
			path.join(root, "device", "qcom", "sm8250", "sepolicy"),
		]);
	});

	it("does NOT recurse beyond two levels for device/* shape (v1 plan-locked depth)", async () => {
		await mkdir("device/google/coral/extra/sepolicy");
		await mkdir("device/google/sunfish/sepolicy");

		const result = await discoverSepolicyRoots(root);
		expect(result).toEqual([path.join(root, "device", "google", "sunfish", "sepolicy")]);
	});

	it("expands vendor/<vendor>/sepolicy one level deep, alphabetically sorted", async () => {
		await mkdir("vendor/qcom/sepolicy");
		await mkdir("vendor/mediatek/sepolicy");

		const result = await discoverSepolicyRoots(root);
		expect(result).toEqual([
			path.join(root, "vendor", "mediatek", "sepolicy"),
			path.join(root, "vendor", "qcom", "sepolicy"),
		]);
	});

	it("combines all three shapes in a full layout", async () => {
		await mkdir("system/sepolicy/public");
		await mkdir("device/google/coral/sepolicy");
		await mkdir("device/google/sunfish/sepolicy");
		await mkdir("device/qcom/sm8250/sepolicy");
		await mkdir("vendor/qcom/sepolicy");

		const result = await discoverSepolicyRoots(root);
		expect(result).toEqual([
			path.join(root, "system", "sepolicy"),
			path.join(root, "device", "google", "coral", "sepolicy"),
			path.join(root, "device", "google", "sunfish", "sepolicy"),
			path.join(root, "device", "qcom", "sm8250", "sepolicy"),
			path.join(root, "vendor", "qcom", "sepolicy"),
		]);
	});

	it("ignores files (not directories) named sepolicy at the search levels", async () => {
		await mkdir("device/google/coral");
		await fs.writeFile(path.join(root, "device", "google", "coral", "sepolicy"), "not a directory");

		const result = await discoverSepolicyRoots(root);
		expect(result).toEqual([]);
	});
});
