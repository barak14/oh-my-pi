import { describe, expect, it } from "bun:test";
import { parseClassFile } from "@oh-my-pi/pi-coding-agent/lsp/protocol/class-index/parser";

describe("parseClassFile — Java", () => {
	it("extracts package + a single top-level public class", () => {
		const src = `
      package android.hardware.camera2;
      public final class CameraManager {
        public void openCamera() {}
      }
    `;
		const r = parseClassFile(src, "CameraManager.java");
		expect(r.language).toBe("java");
		expect(r.packageName).toBe("android.hardware.camera2");
		expect(r.decls).toEqual([{ kind: "class", name: "CameraManager", line: 3, col: 20 }]);
	});

	it("handles abstract / sealed / non-sealed modifiers", () => {
		const src = `
      package x;
      public abstract sealed class Vehicle permits Car, Truck {}
    `;
		const r = parseClassFile(src, "Vehicle.java");
		expect(r.decls[0]).toMatchObject({ kind: "class", name: "Vehicle" });
	});

	it("extracts interface / enum / record / annotation kinds", () => {
		const src = `
      package x;
      public interface Foo {}
      public enum Bar { A, B }
      public record Baz(int n) {}
      public @interface Qux {}
    `;
		const r = parseClassFile(src, "Combined.java");
		expect(r.decls.map(d => d.name)).toEqual(["Foo", "Bar", "Baz", "Qux"]);
		expect(r.decls.map(d => d.kind)).toEqual(["interface", "enum", "record", "annotation"]);
	});

	it("indexes multiple top-level types in one file", () => {
		const src = `
      package x;
      public class Outer {}
      class Helper {}
      interface Marker {}
    `;
		const r = parseClassFile(src, "Multi.java");
		expect(r.decls.map(d => d.name)).toEqual(["Outer", "Helper", "Marker"]);
	});

	it("does NOT index nested / inner types", () => {
		const src = `
      package x;
      public class Outer {
        public static class Inner {}
        private class Nested {}
        enum LocalEnum { A }
      }
    `;
		const r = parseClassFile(src, "Outer.java");
		expect(r.decls).toHaveLength(1);
		expect(r.decls[0]).toMatchObject({ kind: "class", name: "Outer" });
	});

	it("strips // line comments before parsing decls", () => {
		const src = `
      package x;
      // public class Decoy {}
      public class Real {}
    `;
		const r = parseClassFile(src, "Real.java");
		expect(r.decls.map(d => d.name)).toEqual(["Real"]);
	});

	it("strips /* block */ comments before parsing decls", () => {
		const src = `
      package x;
      /* public class Decoy {} */
      public class Real {}
    `;
		const r = parseClassFile(src, "Real.java");
		expect(r.decls.map(d => d.name)).toEqual(["Real"]);
	});

	it("does not index keywords inside string literals", () => {
		const src = `
      package x;
      public class Real {
        String s = "public class Decoy {}";
      }
    `;
		const r = parseClassFile(src, "Real.java");
		expect(r.decls.map(d => d.name)).toEqual(["Real"]);
	});

	it("returns empty package when none declared", () => {
		const src = `
      public class Bare {}
    `;
		const r = parseClassFile(src, "Bare.java");
		expect(r.packageName).toBe("");
		expect(r.decls.map(d => d.name)).toEqual(["Bare"]);
	});

	it("ignores annotations preceding the declaration", () => {
		const src = `
      package x;
      @Deprecated
      @SuppressWarnings("unchecked")
      public class Annotated {}
    `;
		const r = parseClassFile(src, "Annotated.java");
		expect(r.decls.map(d => d.name)).toEqual(["Annotated"]);
	});
});

describe("parseClassFile — Kotlin", () => {
	it("derives language from .kt extension", () => {
		const src = `
      package com.example
      class Foo
    `;
		const r = parseClassFile(src, "Foo.kt");
		expect(r.language).toBe("kotlin");
		expect(r.packageName).toBe("com.example");
		expect(r.decls).toEqual([{ kind: "class", name: "Foo", line: 3, col: 7 }]);
	});

	it("indexes top-level object declarations", () => {
		const src = `
      package x
      object Singleton {}
    `;
		const r = parseClassFile(src, "Singleton.kt");
		expect(r.decls).toEqual([{ kind: "object", name: "Singleton", line: 3, col: 7 }]);
	});

	it("indexes data class with the data-class kind", () => {
		const src = `
      package x
      data class User(val name: String)
    `;
		const r = parseClassFile(src, "User.kt");
		expect(r.decls[0]).toMatchObject({ kind: "data-class", name: "User" });
	});

	it("indexes sealed class with the sealed-class kind", () => {
		const src = `
      package x
      sealed class Result
    `;
		const r = parseClassFile(src, "Result.kt");
		expect(r.decls[0]).toMatchObject({ kind: "sealed-class", name: "Result" });
	});

	it("indexes enum class and annotation class with paired kinds", () => {
		const src = `
      package x
      enum class Color { RED, BLUE }
      annotation class Marker
    `;
		const r = parseClassFile(src, "Pair.kt");
		expect(r.decls.map(d => `${d.kind}:${d.name}`)).toEqual(["enum-class:Color", "annotation-class:Marker"]);
	});

	it("does NOT index nested Kotlin types", () => {
		const src = `
      package x
      class Outer {
        class Nested
        object Companion
        data class Inner(val n: Int)
      }
    `;
		const r = parseClassFile(src, "Outer.kt");
		expect(r.decls).toHaveLength(1);
		expect(r.decls[0]).toMatchObject({ kind: "class", name: "Outer" });
	});

	it("accepts internal / open / abstract modifiers on Kotlin classes", () => {
		const src = `
      package x
      internal abstract open class Base
    `;
		const r = parseClassFile(src, "Base.kt");
		expect(r.decls[0]).toMatchObject({ kind: "class", name: "Base" });
	});
});
