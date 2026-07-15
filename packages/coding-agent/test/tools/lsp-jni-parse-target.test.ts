import { describe, expect, it } from "bun:test";
import { parseJniTarget } from "@oh-my-pi/pi-coding-agent/lsp/protocol/jni/parse-target";

describe("parseJniTarget", () => {
	it("recognises forward direction with a dotted FQN.method", () => {
		const r = parseJniTarget("android.view.SurfaceControl.nativeCreate");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.direction).toBe("forward");
		expect(r.classFqn).toBe("android.view.SurfaceControl");
		expect(r.methodName).toBe("nativeCreate");
	});

	it("recognises forward direction with a hash separator", () => {
		const r = parseJniTarget("android.view.SurfaceControl#nativeCreate");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.direction).toBe("forward");
		expect(r.classFqn).toBe("android.view.SurfaceControl");
		expect(r.methodName).toBe("nativeCreate");
	});

	it("prefers `#` over the trailing `.` when both are present", () => {
		// Class name with a `.` (unusual but legal in some toolchains)
		const r = parseJniTarget("a.b.C#m");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.classFqn).toBe("a.b.C");
		expect(r.methodName).toBe("m");
	});

	it("recognises reverse direction for a `Java_…` symbol", () => {
		const r = parseJniTarget("Java_android_view_SurfaceControl_nativeCreate");
		if ("error" in r) throw new Error(`expected ok, got ${r.error}`);
		expect(r.direction).toBe("reverse");
		expect(r.jniName).toBe("Java_android_view_SurfaceControl_nativeCreate");
		expect(r.reverseCandidates.length).toBeGreaterThan(0);
		expect(r.reverseCandidates[0]).toEqual({
			classFqn: "android.view.SurfaceControl",
			methodName: "nativeCreate",
		});
	});

	it("errors on input that has no method/class split", () => {
		const r = parseJniTarget("loneIdentifier");
		expect("error" in r).toBe(true);
	});

	it("errors on a `Java_…` symbol with no parsable split", () => {
		const r = parseJniTarget("Java_lonely");
		expect("error" in r).toBe(true);
	});
});
