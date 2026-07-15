import { describe, expect, it } from "bun:test";
import {
	type AidlInterface,
	type AidlParcelableForward,
	parseAidl,
} from "@oh-my-pi/pi-coding-agent/lsp/protocol/aidl/parser";

const ONEWAY_LISTENER = `
package android.print;

oneway interface IPrintServicesChangeListener {
    void onPrintServicesChanged();
}
`;

const CONTENT_VALUES = `
package android.content;

parcelable ContentValues;
`;

const CONTENT_OBSERVER = `
package android.database;

import android.net.Uri;

interface IContentObserver
{
    oneway void onChange(boolean selfUpdate, in Uri uri, int userId);
}
`;

const SYNTHETIC = `
package com.quest.synth;

import android.os.Bundle;
import android.net.Uri;

@JavaPassthrough(annotation="@android.annotation.Hide")
interface ISynthetic {
    int add(int a, int b);

    oneway void logEvent(in @nullable String tag, in Bundle payload);

    List<Uri> urisForUser(int userId);

    byte[] hash(in byte[] input);

    Map<String, List<Uri>> fanOut(inout String[] keys);
}

parcelable ForwardOnly;

parcelable StructuredHasBody {
    int a;
    String b;
}
`;

function getInterface(decls: ReadonlyArray<unknown>): AidlInterface {
	const iface = decls.find((d): d is AidlInterface => (d as { kind: string }).kind === "interface");
	if (!iface) throw new Error("no interface decl");
	return iface;
}

describe("parseAidl — IPrintServicesChangeListener (oneway interface)", () => {
	const result = parseAidl(ONEWAY_LISTENER);

	it("parses without errors", () => {
		expect(result.ok).toBe(true);
		expect(result.file.diagnostics.filter(d => d.severity === "error")).toEqual([]);
	});

	it("captures package and no imports", () => {
		expect(result.file.packageName).toBe("android.print");
		expect(result.file.imports).toEqual([]);
	});

	it("extracts the oneway interface with one void method inheriting oneway", () => {
		const iface = getInterface(result.file.declarations);
		expect(iface.name).toBe("IPrintServicesChangeListener");
		expect(iface.fqn).toBe("android.print.IPrintServicesChangeListener");
		expect(iface.oneway).toBe(true);
		expect(iface.methods).toHaveLength(1);
		const m = iface.methods[0]!;
		expect(m.name).toBe("onPrintServicesChanged");
		expect(m.returnType.qname).toBe("void");
		expect(m.params).toEqual([]);
		expect(m.oneway).toBe(true);
	});
});

describe("parseAidl — ContentValues (parcelable forward-decl)", () => {
	const result = parseAidl(CONTENT_VALUES);

	it("parses without errors", () => {
		expect(result.ok).toBe(true);
	});

	it("yields a parcelable forward-decl with full FQN", () => {
		expect(result.file.declarations).toHaveLength(1);
		const decl = result.file.declarations[0] as AidlParcelableForward;
		expect(decl.kind).toBe("parcelable-forward");
		expect(decl.name).toBe("ContentValues");
		expect(decl.fqn).toBe("android.content.ContentValues");
	});
});

describe("parseAidl — IContentObserver (per-method oneway, in-param, import)", () => {
	const result = parseAidl(CONTENT_OBSERVER);

	it("parses without errors", () => {
		expect(result.ok).toBe(true);
	});

	it("captures the Uri import", () => {
		expect(result.file.imports).toContain("android.net.Uri");
	});

	it("interface itself is not oneway", () => {
		const iface = getInterface(result.file.declarations);
		expect(iface.oneway).toBe(false);
	});

	it("per-method oneway is captured independently", () => {
		const iface = getInterface(result.file.declarations);
		expect(iface.methods[0]!.oneway).toBe(true);
	});

	it("captures all three params with correct directions and types", () => {
		const iface = getInterface(result.file.declarations);
		const m = iface.methods[0]!;
		expect(m.params).toHaveLength(3);
		expect(m.params[0]!).toMatchObject({ name: "selfUpdate", direction: null });
		expect(m.params[0]!.type.qname).toBe("boolean");
		expect(m.params[1]!).toMatchObject({ name: "uri", direction: "in" });
		expect(m.params[1]!.type.qname).toBe("Uri");
		expect(m.params[2]!).toMatchObject({ name: "userId", direction: null });
		expect(m.params[2]!.type.qname).toBe("int");
	});
});

describe("parseAidl — ISynthetic (annotations, generics, arrays, structured parcelable)", () => {
	const result = parseAidl(SYNTHETIC);

	it("parses with a warning for the structured parcelable body", () => {
		expect(result.ok).toBe(true);
		const warnings = result.file.diagnostics.filter(d => d.severity === "warning");
		expect(warnings.some(w => /structured parcelable/i.test(w.message))).toBe(true);
	});

	it("captures the top-level annotation on the interface (with raw args)", () => {
		const iface = getInterface(result.file.declarations);
		expect(iface.annotations).toHaveLength(1);
		expect(iface.annotations[0]!.name).toBe("JavaPassthrough");
		expect(iface.annotations[0]!.args).toContain("annotation=");
	});

	it("captures both parcelable forward-decls (structured body folded)", () => {
		const parcelables = result.file.declarations.filter(
			(d): d is AidlParcelableForward => d.kind === "parcelable-forward",
		);
		expect(parcelables.map(p => p.name)).toEqual(["ForwardOnly", "StructuredHasBody"]);
	});

	it("parses generic + array types correctly", () => {
		const iface = getInterface(result.file.declarations);
		const byName = Object.fromEntries(iface.methods.map(m => [m.name, m]));

		expect(byName.urisForUser!.returnType.qname).toBe("List");
		expect(byName.urisForUser!.returnType.generics).toHaveLength(1);
		expect(byName.urisForUser!.returnType.generics[0]!.qname).toBe("Uri");

		expect(byName.hash!.returnType.qname).toBe("byte");
		expect(byName.hash!.returnType.array).toBe(true);
		expect(byName.hash!.params[0]!.type.array).toBe(true);
		expect(byName.hash!.params[0]!.direction).toBe("in");

		const fan = byName.fanOut!;
		expect(fan.returnType.qname).toBe("Map");
		expect(fan.returnType.generics).toHaveLength(2);
		expect(fan.returnType.generics[1]!.qname).toBe("List");
		expect(fan.returnType.generics[1]!.generics[0]!.qname).toBe("Uri");
		expect(fan.params[0]!.direction).toBe("inout");
		expect(fan.params[0]!.type.qname).toBe("String");
		expect(fan.params[0]!.type.array).toBe(true);
	});

	it("recognises per-method oneway independently of interface modifier", () => {
		const iface = getInterface(result.file.declarations);
		expect(iface.oneway).toBe(false);
		expect(iface.methods.find(x => x.name === "logEvent")?.oneway).toBe(true);
		expect(iface.methods.find(x => x.name === "add")?.oneway).toBe(false);
	});

	it("captures @nullable annotation on a parameter", () => {
		const iface = getInterface(result.file.declarations);
		const logEvent = iface.methods.find(x => x.name === "logEvent")!;
		const tagParam = logEvent.params.find(p => p.name === "tag")!;
		expect(tagParam.annotations.map(a => a.name)).toContain("nullable");
	});
});

describe("parseAidl — error / skip-with-diagnostic handling", () => {
	it("flags missing package declaration", () => {
		const result = parseAidl(`interface IFoo { void x(); }`);
		expect(result.ok).toBe(false);
		expect(result.file.diagnostics.some(d => d.severity === "error" && /package/i.test(d.message))).toBe(true);
	});

	it("skips an unsupported union and keeps going", () => {
		const src = `
package p;

union U { int a; String b; }

interface IFoo { void ping(); }
`;
		const result = parseAidl(src);
		const warnings = result.file.diagnostics.filter(d => d.severity === "warning");
		expect(warnings.some(w => /union/i.test(w.message))).toBe(true);
		const iface = getInterface(result.file.declarations);
		expect(iface.name).toBe("IFoo");
		expect(iface.methods[0]!.name).toBe("ping");
	});

	it("skips an unsupported enum and keeps going", () => {
		const src = `
package p;

enum E { A, B, C }

interface IBar { void q(); }
`;
		const result = parseAidl(src);
		const warnings = result.file.diagnostics.filter(d => d.severity === "warning");
		expect(warnings.some(w => /enum/i.test(w.message))).toBe(true);
		expect(getInterface(result.file.declarations).name).toBe("IBar");
	});

	it("skips a nested const inside an interface and keeps the rest", () => {
		const src = `
package p;
interface IConst {
    const int FOO = 5;
    void real();
}
`;
		const result = parseAidl(src);
		const warnings = result.file.diagnostics.filter(d => d.severity === "warning");
		expect(warnings.some(w => /const/i.test(w.message))).toBe(true);
		const iface = getInterface(result.file.declarations);
		expect(iface.methods.map(m => m.name)).toContain("real");
	});

	it("preserves source line/col for the interface declaration", () => {
		const result = parseAidl(ONEWAY_LISTENER);
		const iface = getInterface(result.file.declarations);
		expect(iface.line).toBeGreaterThan(0);
		expect(iface.col).toBeGreaterThan(0);
	});
});
