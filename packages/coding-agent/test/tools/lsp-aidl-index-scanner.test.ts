import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAidlIndex } from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/index-scanner";
import { clearAllForTest, invalidateForFile } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-aidl-scanner-"));
	clearAllForTest();
});

afterEach(async () => {
	clearAllForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeAidl(rel: string, body: string): Promise<void> {
	const abs = path.join(cwd, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, body, "utf8");
}

const SVC_MGR = `
package android.os;
interface IServiceManager {
    void addService(String name);
}
`;

const CONTENT_OBS = `
package android.database;
interface IContentObserver {
    oneway void onChange(boolean s);
}
`;

describe("getAidlIndex — enumeration and keying", () => {
	it("scans .aidl files in the workspace and keys interfaces / parcelables", async () => {
		await writeAidl("aidl/IServiceManager.aidl", SVC_MGR);
		await writeAidl("aidl/Parcels.aidl", `package android.os; parcelable ParcelFileDescriptor;`);
		const index = await getAidlIndex(cwd, undefined);
		expect(index.stats.filesScanned).toBe(2);
		expect(index.stats.interfaces).toBe(1);
		expect(index.stats.parcelables).toBe(1);
		expect(index.byFqn.has("android.os.IServiceManager")).toBe(true);
		expect(index.byFqn.has("android.os.ParcelFileDescriptor")).toBe(true);
		expect(index.byShortName.get("IServiceManager")?.length).toBe(1);
		expect(index.byShortName.get("ParcelFileDescriptor")?.length).toBe(1);
	});

	it("keys ambiguous short names across packages", async () => {
		await writeAidl("a/IDup.aidl", `package a; interface IDup { void p(); }`);
		await writeAidl("b/IDup.aidl", `package b; interface IDup { void p(); }`);
		const index = await getAidlIndex(cwd, undefined);
		expect(index.byShortName.get("IDup")?.length).toBe(2);
		expect(index.byFqn.has("a.IDup")).toBe(true);
		expect(index.byFqn.has("b.IDup")).toBe(true);
	});

	it("returns an empty index when no .aidl files are present", async () => {
		const index = await getAidlIndex(cwd, undefined);
		expect(index.stats.filesScanned).toBe(0);
		expect(index.entries.length).toBe(0);
	});
});

describe("getAidlIndex — scope override (.omp/scope.yaml)", () => {
	it("scans the whole workspace gitignore-aware when no scope.yaml is present", async () => {
		await writeAidl("alpha/IAlpha.aidl", `package alpha; interface IAlpha { void p(); }`);
		await writeAidl("beta/IBeta.aidl", `package beta; interface IBeta { void p(); }`);
		const index = await getAidlIndex(cwd, undefined);
		expect(index.byFqn.has("alpha.IAlpha")).toBe(true);
		expect(index.byFqn.has("beta.IBeta")).toBe(true);
	});

	it("respects indexedRoots in .omp/scope.yaml", async () => {
		await writeAidl("alpha/IAlpha.aidl", `package alpha; interface IAlpha { void p(); }`);
		await writeAidl("beta/IBeta.aidl", `package beta; interface IBeta { void p(); }`);
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await fs.writeFile(path.join(cwd, ".omp", "scope.yaml"), `indexedRoots:\n  - alpha\n`, "utf8");
		const index = await getAidlIndex(cwd, undefined);
		expect(index.byFqn.has("alpha.IAlpha")).toBe(true);
		expect(index.byFqn.has("beta.IBeta")).toBe(false);
	});

	it("respects skipRoots in .omp/scope.yaml", async () => {
		await writeAidl("alpha/IAlpha.aidl", `package alpha; interface IAlpha { void p(); }`);
		await writeAidl("vendored/IVend.aidl", `package vendored; interface IVend { void p(); }`);
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await fs.writeFile(path.join(cwd, ".omp", "scope.yaml"), `skipRoots:\n  - vendored\n`, "utf8");
		const index = await getAidlIndex(cwd, undefined);
		expect(index.byFqn.has("alpha.IAlpha")).toBe(true);
		expect(index.byFqn.has("vendored.IVend")).toBe(false);
	});
});

describe("getAidlIndex — cache + writethrough invalidation", () => {
	it("returns the same cached object across calls until invalidation", async () => {
		await writeAidl("a.aidl", CONTENT_OBS);
		const first = await getAidlIndex(cwd, undefined);
		const second = await getAidlIndex(cwd, undefined);
		expect(second).toBe(first);
	});

	it("invalidateForFile drops the cache for `.aidl` writethrough", async () => {
		await writeAidl("a.aidl", CONTENT_OBS);
		const first = await getAidlIndex(cwd, undefined);
		invalidateForFile(cwd, path.join(cwd, "a.aidl"));
		const second = await getAidlIndex(cwd, undefined);
		expect(second).not.toBe(first);
		expect(second.byFqn.has("android.database.IContentObserver")).toBe(true);
	});

	it("invalidateForFile leaves the cache intact for non-aidl writes", async () => {
		await writeAidl("a.aidl", CONTENT_OBS);
		const first = await getAidlIndex(cwd, undefined);
		invalidateForFile(cwd, path.join(cwd, "README.md"));
		const second = await getAidlIndex(cwd, undefined);
		expect(second).toBe(first);
	});
});
