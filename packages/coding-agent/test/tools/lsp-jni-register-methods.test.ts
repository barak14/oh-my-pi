import { describe, expect, it } from "bun:test";
import { findJniRegisterMethods } from "@oh-my-pi/pi-coding-agent/lsp/protocol/jni/register-methods-finder";

describe("findJniRegisterMethods", () => {
	it("extracts a single-row table", () => {
		const text = `
			static const JNINativeMethod gMethods[] = {
				{ "nativeCreate", "(Ljava/lang/String;)J", (void*) android_view_SurfaceControl_nativeCreate },
			};
		`;
		const r = findJniRegisterMethods(text);
		expect(r.tables).toHaveLength(1);
		expect(r.tables[0]?.variable).toBe("gMethods");
		const row = r.tables[0]?.rows[0];
		expect(row?.javaName).toBe("nativeCreate");
		expect(row?.signature).toBe("(Ljava/lang/String;)J");
		expect(row?.cppFunction).toBe("(void*) android_view_SurfaceControl_nativeCreate");
		expect(typeof row?.line).toBe("number");
		expect(typeof row?.col).toBe("number");
	});

	it("extracts multiple rows preserving order", () => {
		const text = `
			JNINativeMethod methods[] = {
				{ "nativeA", "()V", a },
				{ "nativeB", "(I)I", b },
				{ "nativeC", "(Ljava/lang/String;)V", c },
			};
		`;
		const r = findJniRegisterMethods(text);
		expect(r.tables[0]?.rows.map(row => row.javaName)).toEqual(["nativeA", "nativeB", "nativeC"]);
	});

	it("handles multiple tables in one file", () => {
		const text = `
			static const JNINativeMethod gOne[] = {
				{ "first", "()V", f },
			};
			static const JNINativeMethod gTwo[] = {
				{ "second", "()V", g },
			};
		`;
		const r = findJniRegisterMethods(text);
		expect(r.tables.map(t => t.variable)).toEqual(["gOne", "gTwo"]);
	});

	it("preserves the function-pointer cast text in cppFunction", () => {
		const text = `
			JNINativeMethod m[] = {
				{ "x", "()V", reinterpret_cast<void*>(my_native_x) },
			};
		`;
		const r = findJniRegisterMethods(text);
		expect(r.tables[0]?.rows[0]?.cppFunction).toBe("reinterpret_cast<void*>(my_native_x)");
	});

	it("records 1-based line/col of each row opener", () => {
		const text = [
			"static const JNINativeMethod methods[] = {",
			'  { "a", "()V", fa },',
			'  { "b", "()V", fb },',
			"};",
		].join("\n");
		const r = findJniRegisterMethods(text);
		const rows = r.tables[0]?.rows ?? [];
		expect(rows[0]?.line).toBe(2);
		expect(rows[1]?.line).toBe(3);
	});

	it("returns no tables for a file without JNINativeMethod", () => {
		const text = `void unrelated() { /* nothing */ }`;
		expect(findJniRegisterMethods(text).tables).toEqual([]);
	});

	it("skips a malformed row (missing third cell)", () => {
		const text = `
			JNINativeMethod m[] = {
				{ "good", "()V", fg },
				{ "bad", "()V" }
			};
		`;
		const r = findJniRegisterMethods(text);
		expect(r.tables[0]?.rows.map(row => row.javaName)).toEqual(["good"]);
	});

	it("handles signed-array forms (`[N]`) and `const` qualifiers", () => {
		const text = `
			const JNINativeMethod kMethods[3] = {
				{ "a", "()V", a },
				{ "b", "()V", b },
				{ "c", "()V", c },
			};
		`;
		const r = findJniRegisterMethods(text);
		expect(r.tables[0]?.rows).toHaveLength(3);
	});

	it("handles a complex signature with array + object types", () => {
		const text = `
			JNINativeMethod m[] = {
				{ "f", "([B[Ljava/lang/String;Z)V", fp },
			};
		`;
		const r = findJniRegisterMethods(text);
		expect(r.tables[0]?.rows[0]?.signature).toBe("([B[Ljava/lang/String;Z)V");
	});
});
