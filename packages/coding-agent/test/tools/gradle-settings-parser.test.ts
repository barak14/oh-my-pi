import { describe, expect, it } from "bun:test";
import { parseGradleSettings } from "@oh-my-pi/pi-coding-agent/lsp/protocol/gradle/settings-parser";

const FILE = "settings.gradle";

describe("parseGradleSettings", () => {
	it("parses a basic include with parens and double quotes", () => {
		const r = parseGradleSettings(`include(":app")\n`, FILE);
		expect(r.includes).toEqual([{ name: ":app", line: 1 }]);
		expect(r.diagnostics).toEqual([]);
	});

	it("parses multiple includes in one call", () => {
		const r = parseGradleSettings(`include(":app", ":lib", ":tools:gen")\n`, FILE);
		expect(r.includes.map(i => i.name)).toEqual([":app", ":lib", ":tools:gen"]);
		expect(r.includes.every(i => i.line === 1)).toBe(true);
	});

	it("parses nested colon paths", () => {
		const r = parseGradleSettings(`include(":a:b:c")\n`, FILE);
		expect(r.includes).toEqual([{ name: ":a:b:c", line: 1 }]);
	});

	it("parses include without parens (Groovy command-style)", () => {
		const r = parseGradleSettings(`include ':app'\ninclude ":lib"\n`, FILE);
		expect(r.includes.map(i => i.name)).toEqual([":app", ":lib"]);
		expect(r.includes[0].line).toBe(1);
		expect(r.includes[1].line).toBe(2);
	});

	it("captures project().projectDir overrides", () => {
		const text = `include(":native")\n` + `project(":native").projectDir = file("../external/native")\n`;
		const r = parseGradleSettings(text, FILE);
		expect(r.includes).toEqual([{ name: ":native", line: 1 }]);
		expect(r.projectDirOverrides.get(":native")).toBe("../external/native");
	});

	it("strips // line and /* */ block comments before parsing", () => {
		const text = `// include(":commented-out")\n` + `/* include(":also-out") */\n` + `include(":real")\n`;
		const r = parseGradleSettings(text, FILE);
		expect(r.includes.map(i => i.name)).toEqual([":real"]);
		expect(r.includes[0].line).toBe(3);
	});

	it("emits a warn diagnostic for malformed include with no string literal", () => {
		const r = parseGradleSettings(`include()\n`, FILE);
		expect(r.includes).toEqual([]);
		expect(r.diagnostics.length).toBe(1);
		expect(r.diagnostics[0]).toMatchObject({ severity: "warn", file: FILE, line: 1 });
	});

	it("returns empty result for blank settings file", () => {
		const r = parseGradleSettings(``, FILE);
		expect(r.includes).toEqual([]);
		expect(r.projectDirOverrides.size).toBe(0);
		expect(r.diagnostics).toEqual([]);
	});

	it("tolerates Kotlin DSL syntax mixed with Groovy", () => {
		const text = `rootProject.name = "demo"\n` + `include(":kotlin-style")\n` + `include ':groovy-style'\n`;
		const r = parseGradleSettings(text, FILE);
		expect(r.includes.map(i => i.name)).toEqual([":kotlin-style", ":groovy-style"]);
	});

	it("parses single-quoted and double-quoted string includes", () => {
		const r = parseGradleSettings(`include(':single')\ninclude(":double")\n`, FILE);
		expect(r.includes.map(i => i.name)).toEqual([":single", ":double"]);
	});

	it("does not match includeBuild as include", () => {
		const r = parseGradleSettings(`includeBuild(":nope")\ninclude(":real")\n`, FILE);
		expect(r.includes.map(i => i.name)).toEqual([":real"]);
	});
});
