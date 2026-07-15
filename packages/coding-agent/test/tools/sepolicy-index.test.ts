import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildSepolicyIndex,
	buildSepolicyIndexFromConfig,
	defaultSepolicyIndexerConfig,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/sepolicy/index";

let root: string;

async function write(rel: string, content: string): Promise<void> {
	const abs = path.join(root, rel);
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await Bun.write(abs, content);
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sepolicy-index-"));
});

afterEach(async () => {
	if (root) await fs.rm(root, { recursive: true, force: true });
});

describe("buildSepolicyIndex — TE rules", () => {
	it("keys allow rules by scontext::tcontext::tclass and exposes the secondary tcontext+class index", async () => {
		await write(
			"system/sepolicy/public/foo.te",
			[
				"type foo_type, file_type;",
				"type bar_domain;",
				"allow bar_domain foo_type:file { read open };",
				"allow other_domain foo_type:file read;",
			].join("\n"),
		);

		const index = await buildSepolicyIndex([root]);

		expect(index.allowsByContext.has("bar_domain::foo_type::file")).toBe(true);
		const matches = index.allowsByContext.get("bar_domain::foo_type::file")!;
		expect(matches).toHaveLength(1);
		expect(matches[0]!.file).toBe("system/sepolicy/public/foo.te");
		expect(matches[0]!.line).toBe(3);

		const similar = index.allowsByTcontextClass.get("foo_type::file")!;
		expect(similar).toHaveLength(2);
		expect(new Set(similar.map(r => r.scontext))).toEqual(new Set(["bar_domain", "other_domain"]));
	});

	it("joins brace-list tclasses with a comma in source order", async () => {
		await write("foo.te", "allow domA tgtT:{ binder transfer } { call transfer };");
		const index = await buildSepolicyIndex([root]);
		expect(index.allowsByContext.has("domA::tgtT::binder,transfer")).toBe(true);
		expect(index.allowsByTcontextClass.has("tgtT::binder,transfer")).toBe(true);
	});

	it("separates allow / neverallow / dontaudit into distinct maps", async () => {
		await write(
			"a.te",
			["allow d1 t1:file read;", "neverallow d2 t2:file write;", "dontaudit d3 t3:file open;"].join("\n"),
		);
		const index = await buildSepolicyIndex([root]);
		expect(index.allowsByContext.has("d1::t1::file")).toBe(true);
		expect(index.neverallowsByContext.has("d2::t2::file")).toBe(true);
		expect(index.dontauditsByContext.has("d3::t3::file")).toBe(true);
		expect(index.allowsByTcontextClass.has("t2::file")).toBe(false);
	});
});

describe("buildSepolicyIndex — types and attributes", () => {
	it("records first-declaration-wins for types and surfaces a duplicate diagnostic", async () => {
		await write("a.te", "type msr_device, file_type;");
		await write("b.te", "type msr_device;");

		const index = await buildSepolicyIndex([root]);
		expect(index.typesByName.size).toBe(1);
		const dup = index.diagnostics.find(d => d.message.includes("duplicate type 'msr_device'"));
		expect(dup).toBeDefined();
		expect(["a.te", "b.te"]).toContain(dup!.file);
	});

	it("aggregates type→attribute associations from inline + standalone forms", async () => {
		await write(
			"a.te",
			[
				"type foo, file_type, data_file_type;",
				"typeattribute foo core_data_file_type;",
				"typeattribute foo mlstrustedobject;",
			].join("\n"),
		);
		const index = await buildSepolicyIndex([root]);
		const attrs = index.typeAttributeAssocs.get("foo")!;
		expect(attrs).toEqual(new Set(["file_type", "data_file_type", "core_data_file_type", "mlstrustedobject"]));
	});

	it("records attribute declarations with first-wins + duplicate diagnostic", async () => {
		await write("a.te", "attribute appdomain;");
		await write("b.te", "attribute appdomain;");
		const index = await buildSepolicyIndex([root]);
		expect(index.attributesByName.size).toBe(1);
		expect(index.diagnostics.some(d => d.message.includes("duplicate attribute 'appdomain'"))).toBe(true);
	});
});

describe("buildSepolicyIndex — *_contexts", () => {
	it("parses file_contexts and preserves walk order", async () => {
		await write(
			"system/sepolicy/private/file_contexts",
			["/system/bin/init   u:object_r:init_exec:s0", "/data/local/tmp(/.*)?  u:object_r:shell_data_file:s0"].join(
				"\n",
			),
		);
		await write("device/qcom/sepolicy/file_contexts", "/dev/msr[0-9]+   u:object_r:msr_device:s0\n");
		const index = await buildSepolicyIndex([root]);
		expect(index.fileContexts).toHaveLength(3);
		const types = new Set(index.fileContexts.map(e => e.context.type));
		expect(types).toEqual(new Set(["init_exec", "shell_data_file", "msr_device"]));
		const msr = index.fileContexts.find(e => e.context.type === "msr_device")!;
		expect(msr.file).toBe("device/qcom/sepolicy/file_contexts");
	});

	it("keys service_contexts by name and counts entries; duplicate service surfaces diagnostic", async () => {
		await write(
			"system/sepolicy/private/service_contexts",
			["camera          u:object_r:camera_service:s0", "*               u:object_r:default_android_service:s0"].join(
				"\n",
			),
		);
		await write("vendor/sepolicy/service_contexts", "camera          u:object_r:vendor_camera_service:s0\n");
		const index = await buildSepolicyIndex([root]);
		expect(index.serviceContexts.size).toBe(2);
		// Last-write-wins. Walk order is sorted so vendor/ < system/sepolicy/.
		// Duplicate diagnostic must still fire either way.
		expect(index.diagnostics.some(d => d.message.includes("duplicate service_contexts entry for 'camera'"))).toBe(
			true,
		);
	});

	it("parses property_contexts and genfs_contexts", async () => {
		await write(
			"system/sepolicy/private/property_contexts",
			"persist.sys.   u:object_r:system_prop:s0  exact bool\n",
		);
		await write(
			"system/sepolicy/private/genfs_contexts",
			"genfscon proc /sys/kernel/random/uuid u:object_r:proc_random:s0\n",
		);
		const index = await buildSepolicyIndex([root]);
		expect(index.propertyContexts).toHaveLength(1);
		expect(index.genfsContexts).toHaveLength(1);
		expect(index.genfsContexts[0]!.fsType).toBe("proc");
	});
});

describe("buildSepolicyIndex — macros", () => {
	it("detects te_macros (no extension) and te_macros.te variants; .te plain files are TE-parsed", async () => {
		await write(
			"system/sepolicy/public/te_macros",
			"define(`binder_call', `\nallow $1 $2:binder { call transfer };\nallow $2 $1:binder transfer;\n')\n",
		);
		await write(
			"device/google/te_macros.te",
			"define(`hal_client_domain', `\ntypeattribute $1 halclientdomain;\n')\n",
		);
		await write("vendor/foo.te", "type vendor_data_file, file_type;");
		const index = await buildSepolicyIndex([root]);
		expect(index.macros.has("binder_call")).toBe(true);
		expect(index.macros.has("hal_client_domain")).toBe(true);
		expect(index.macros.size).toBe(2);
		expect(index.typesByName.has("vendor_data_file")).toBe(true);
		expect(index.macros.has("vendor_data_file")).toBe(false);
		expect(index.stats.teFiles).toBe(1);
	});

	it("first-write-wins on macro-name collision with a diagnostic", async () => {
		await write("a/te_macros", "define(`m1', `bar')\n");
		await write("b/te_macros", "define(`m1', `baz')\n");
		const index = await buildSepolicyIndex([root]);
		expect(index.macros.size).toBe(1);
		expect(index.diagnostics.some(d => d.message.includes("duplicate macro 'm1'"))).toBe(true);
	});
});

describe("buildSepolicyIndex — diagnostics + skip + stats", () => {
	it("skips out/, prebuilts/, .repo/, compatibility_matrices/, and node_modules/", async () => {
		await write("out/host/te_macros", "define(`out_only', `bar')\n");
		await write("prebuilts/sepolicy/foo.te", "type prebuilt_type;");
		await write(".repo/manifests/foo.te", "type repo_type;");
		await write("hardware/interfaces/compatibility_matrices/file_contexts", "/x u:object_r:matrix_x:s0\n");
		await write("node_modules/.bin/foo.te", "type pkg_type;");
		await write("system/sepolicy/foo.te", "type real_type;");

		const index = await buildSepolicyIndex([root]);
		expect(index.typesByName.has("real_type")).toBe(true);
		expect(index.typesByName.has("prebuilt_type")).toBe(false);
		expect(index.typesByName.has("repo_type")).toBe(false);
		expect(index.typesByName.has("pkg_type")).toBe(false);
		expect(index.macros.has("out_only")).toBe(false);
		expect(index.fileContexts).toHaveLength(0);
	});

	it("records stats for te files / macros / context lines / duration", async () => {
		await write("a.te", "type t1;\nallow s t1:file read;");
		await write("b.te", "type t2;");
		await write("file_contexts", ["/a  u:object_r:t1:s0", "/b  u:object_r:t2:s0"].join("\n"));
		await write("service_contexts", "svc  u:object_r:t1:s0\n");
		await write("te_macros", "define(`m1', `bar')\ndefine(`m2', `baz')\n");
		const index = await buildSepolicyIndex([root]);
		expect(index.stats.teFiles).toBe(2);
		expect(index.stats.fileContextsLines).toBe(2);
		expect(index.stats.serviceContextsLines).toBe(1);
		expect(index.stats.macroDefinitions).toBe(2);
		expect(typeof index.stats.durationMs).toBe("number");
	});

	it("returns empty maps for an empty tree without throwing", async () => {
		await write("readme.md", "# nothing sepolicy-y here\n");
		const index = await buildSepolicyIndex([root]);
		expect(index.typesByName.size).toBe(0);
		expect(index.allowsByContext.size).toBe(0);
		expect(index.fileContexts).toEqual([]);
		expect(index.macros.size).toBe(0);
		expect(index.stats.teFiles).toBe(0);
	});

	it("honours buildSepolicyIndexFromConfig with a custom skipRoots set", async () => {
		await write("vendor/sepolicy/foo.te", "type vendor_only;");
		await write("system/sepolicy/foo.te", "type system_only;");
		const index = await buildSepolicyIndexFromConfig({
			...defaultSepolicyIndexerConfig(root),
			skipRoots: ["vendor"],
		});
		expect(index.typesByName.has("system_only")).toBe(true);
		expect(index.typesByName.has("vendor_only")).toBe(false);
	});
});
