import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";
import { runProtocol } from "@oh-my-pi/pi-coding-agent/lsp/protocol/protocol-dispatch";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-jni-protocol-"));
	clearAllForTest();
});

afterEach(async () => {
	clearAllForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

describe("runProtocol jni declaration", () => {
	it("emits short + long form for a forward Java FQN.method target", async () => {
		const r = await runProtocol(
			{ name: "jni", mode: "declaration", target: "android.view.SurfaceControl.nativeCreate" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("short form: Java_android_view_SurfaceControl_nativeCreate");
		expect(r.output).toContain("long form (overload): Java_android_view_SurfaceControl_nativeCreate__<mangled-args>");
	});

	it("accepts the hash-form separator", async () => {
		const r = await runProtocol(
			{ name: "jni", mode: "declaration", target: "android.view.SurfaceControl#nativeCreate" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("Java_android_view_SurfaceControl_nativeCreate");
	});

	it("emits candidate splits for a reverse Java_… symbol target", async () => {
		const r = await runProtocol(
			{
				name: "jni",
				mode: "declaration",
				target: "Java_android_view_SurfaceControl_nativeCreate",
			},
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("candidate Java split(s)");
		expect(r.output).toContain("- android.view.SurfaceControl.nativeCreate");
	});

	it("reports an error message when the target has no separator", async () => {
		const r = await runProtocol({ name: "jni", mode: "declaration", target: "loneIdentifier" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toMatch(/^jni: Cannot split/);
	});
});

describe("runProtocol jni implementations", () => {
	it("finds dynamic JNINativeMethod table rows by Java method name", async () => {
		const cppPath = path.join(cwd, "android_view_SurfaceControl.cpp");
		await fs.writeFile(
			cppPath,
			[
				'#include "jni.h"',
				"static const JNINativeMethod gMethods[] = {",
				'  { "nativeCreate", "(Ljava/lang/String;)J", (void*) android_view_SurfaceControl_nativeCreate },',
				'  { "nativeRelease", "(J)V", (void*) android_view_SurfaceControl_nativeRelease },',
				"};",
			].join("\n"),
			"utf8",
		);
		const r = await runProtocol(
			{ name: "jni", mode: "implementations", target: "android.view.SurfaceControl.nativeCreate" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("expected JNI symbol: Java_android_view_SurfaceControl_nativeCreate");
		expect(r.output).toContain("dynamic");
		expect(r.output).toContain("android_view_SurfaceControl.cpp");
		expect(r.output).toContain("[gMethods]");
	});

	it("does not report rows from a non-matching method", async () => {
		const cppPath = path.join(cwd, "android_view_SurfaceControl.cpp");
		await fs.writeFile(
			cppPath,
			[
				"static const JNINativeMethod gMethods[] = {",
				'  { "nativeRelease", "(J)V", (void*) impl_nativeRelease },',
				"};",
			].join("\n"),
			"utf8",
		);
		const r = await runProtocol(
			{ name: "jni", mode: "implementations", target: "android.view.SurfaceControl.nativeCreate" },
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toMatch(/No C\+\+ implementations found/);
	});

	it("rejects a reverse Java_… target with a clear hint", async () => {
		const r = await runProtocol(
			{
				name: "jni",
				mode: "implementations",
				target: "Java_android_view_SurfaceControl_nativeCreate",
			},
			{ cwd },
		);
		expect(r.success).toBe(true);
		expect(r.output).toContain("'implementations' takes a Java-side target");
	});

	it("ignores tables that don't match the requested method", async () => {
		const cppPath = path.join(cwd, "decoy.cpp");
		await fs.writeFile(
			cppPath,
			["static const JNINativeMethod gOther[] = {", '  { "somethingElse", "()V", impl_somethingElse },', "};"].join(
				"\n",
			),
			"utf8",
		);
		const r = await runProtocol({ name: "jni", mode: "implementations", target: "com.x.Y.notHere" }, { cwd });
		expect(r.success).toBe(true);
		expect(r.output).toMatch(/No C\+\+ implementations found/);
		// Decoy file was scanned but produced no row hits — counts as searched.
		expect(r.output).toContain("candidate file(s) for JNINativeMethod tables");
	});
});

describe("runProtocol input validation", () => {
	it("requires the name field", async () => {
		const r = await runProtocol({ name: "", mode: "declaration", target: "a.b.c" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("'name' is required");
	});

	it("requires the mode field", async () => {
		const r = await runProtocol({ name: "jni", mode: "", target: "a.b.c" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("'mode' is required");
	});

	it("requires the target field", async () => {
		const r = await runProtocol({ name: "jni", mode: "declaration", target: "" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("'target' is required");
	});

	it("rejects unknown protocol names", async () => {
		const r = await runProtocol({ name: "wat", mode: "declaration", target: "a.b.c" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("unknown name 'wat'");
	});

	it("rejects unknown jni modes", async () => {
		const r = await runProtocol({ name: "jni", mode: "wat", target: "a.b.c" }, { cwd });
		expect(r.success).toBe(false);
		expect(r.output).toContain("unknown mode 'wat'");
	});
});
