import { describe, expect, it } from "bun:test";
import { parseGradleDependencies } from "@oh-my-pi/pi-coding-agent/lsp/protocol/maven/parser";

describe("parseGradleDependencies", () => {
	it("parses a single string-form double-quoted coordinate", () => {
		const src = `
dependencies {
	implementation "androidx.core:core-ktx:1.12.0"
}
`;
		const { deps, diagnostics } = parseGradleDependencies(src, "build.gradle");
		expect(diagnostics).toEqual([]);
		expect(deps).toHaveLength(1);
		expect(deps[0]?.coord).toEqual({ group: "androidx.core", artifact: "core-ktx", version: "1.12.0" });
		expect(deps[0]?.configuration).toBe("implementation");
		expect(deps[0]?.line).toBe(3);
	});

	it("parses single-quoted Groovy string form", () => {
		const src = `
dependencies {
	api 'com.example:lib:2.0'
}
`;
		const { deps } = parseGradleDependencies(src, "build.gradle");
		expect(deps).toHaveLength(1);
		expect(deps[0]?.coord.artifact).toBe("lib");
		expect(deps[0]?.configuration).toBe("api");
	});

	it("parses single-quoted strings inside a Kotlin DSL file", () => {
		// Kotlin DSL technically doesn't accept single quotes — but real
		// projects sometimes mix; the parser should still extract them.
		const src = `
dependencies {
	implementation('com.example:single-quoted:1.0')
}
`;
		const { deps } = parseGradleDependencies(src, "build.gradle.kts");
		expect(deps).toHaveLength(1);
		expect(deps[0]?.coord.version).toBe("1.0");
	});

	it("parses map-form coordinate with group/name/version keywords", () => {
		const src = `
dependencies {
	implementation(group: "org.foo", name: "bar", version: "3.1.4")
}
`;
		const { deps, diagnostics } = parseGradleDependencies(src, "build.gradle");
		expect(diagnostics).toEqual([]);
		expect(deps).toHaveLength(1);
		expect(deps[0]?.coord).toEqual({ group: "org.foo", artifact: "bar", version: "3.1.4" });
	});

	it("captures multiple deps in a single dependencies block", () => {
		const src = `
dependencies {
	implementation "a:b:1"
	api "c:d:2"
	testImplementation "e:f:3"
}
`;
		const { deps } = parseGradleDependencies(src, "build.gradle");
		expect(deps.map(d => d.configuration)).toEqual(["implementation", "api", "testImplementation"]);
		expect(deps.map(d => d.coord.artifact)).toEqual(["b", "d", "f"]);
	});

	it("captures deps across multiple dependencies blocks", () => {
		const src = `
dependencies {
	implementation "x:y:1"
}
subprojects {
	dependencies {
		api "u:v:2"
	}
}
`;
		const { deps } = parseGradleDependencies(src, "build.gradle");
		expect(deps).toHaveLength(2);
		expect(deps.map(d => d.coord.group)).toEqual(["x", "u"]);
	});

	it("recognises kapt and ksp configurations", () => {
		const src = `
dependencies {
	kapt "com.google.dagger:dagger-compiler:2.50"
	ksp "androidx.room:room-compiler:2.6.0"
	annotationProcessor "javax.inject:javax.inject:1"
}
`;
		const { deps } = parseGradleDependencies(src, "build.gradle.kts");
		expect(deps.map(d => d.configuration)).toEqual(["kapt", "ksp", "annotationProcessor"]);
		expect(deps).toHaveLength(3);
	});

	it("strips // line comments and /* block */ comments before parsing", () => {
		const src = `
dependencies {
	// implementation "commented:out:1"
	/* implementation "also:commented:out" */
	implementation "real:dep:1.0"
}
`;
		const { deps } = parseGradleDependencies(src, "build.gradle");
		expect(deps).toHaveLength(1);
		expect(deps[0]?.coord.artifact).toBe("dep");
	});

	it("emits a diagnostic for a malformed coordinate without crashing", () => {
		const src = `
dependencies {
	implementation "no-colons-at-all"
}
`;
		const { deps, diagnostics } = parseGradleDependencies(src, "build.gradle");
		expect(deps).toEqual([]);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("warn");
		expect(diagnostics[0]?.line).toBe(3);
		expect(diagnostics[0]?.message).toContain("no-colons-at-all");
	});

	it("returns no deps for an empty dependencies block", () => {
		const src = `
dependencies {
}
`;
		const { deps, diagnostics } = parseGradleDependencies(src, "build.gradle");
		expect(deps).toEqual([]);
		expect(diagnostics).toEqual([]);
	});

	it("handles a multi-line dependencies block with mid-block continuation", () => {
		const src = `
dependencies {
	implementation(
		"com.example:multiline:1.2.3"
	)
}
`;
		const { deps } = parseGradleDependencies(src, "build.gradle.kts");
		expect(deps).toHaveLength(1);
		expect(deps[0]?.coord).toEqual({ group: "com.example", artifact: "multiline", version: "1.2.3" });
	});

	it("warns on unresolved variable references like $kotlinVersion", () => {
		const src = `
dependencies {
	implementation("org.jetbrains.kotlin:kotlin-stdlib:$kotlinVersion")
}
`;
		const { deps, diagnostics } = parseGradleDependencies(src, "build.gradle.kts");
		expect(deps).toEqual([]);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("warn");
		expect(diagnostics[0]?.message).toContain("unresolved variable");
	});

	it('ignores project(":foo") references silently', () => {
		const src = `
dependencies {
	implementation project(":foo:bar")
	implementation "real:dep:1.0"
}
`;
		const { deps, diagnostics } = parseGradleDependencies(src, "build.gradle");
		expect(deps).toHaveLength(1);
		expect(deps[0]?.coord.artifact).toBe("dep");
		expect(diagnostics).toEqual([]);
	});
});
