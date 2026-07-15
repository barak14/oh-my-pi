import { describe, expect, it } from "bun:test";
import { extractEmittedCoord } from "@oh-my-pi/pi-coding-agent/lsp/protocol/maven/bp-coord-extractor";

function input(name: string, body: string): { name: string; body: string; file: string; line: number } {
	return { name, body, file: "Android.bp", line: 10 };
}

describe("extractEmittedCoord", () => {
	it("parses an explicit gradle_maven_coord triplet", () => {
		const body = `
			name: "CommonUI",
			gradle_maven_coord: "com.quest.android:common-ui:1.4.0",
		`;
		const { coord, diagnostics } = extractEmittedCoord(input("CommonUI", body));
		expect(diagnostics).toEqual([]);
		expect(coord).toEqual({
			group: "com.quest.android",
			artifact: "common-ui",
			version: "1.4.0",
		});
	});

	it("parses split gradle_group / gradle_artifact / gradle_version fields", () => {
		const body = `
			name: "CommonUI",
			gradle_group: "com.quest",
			gradle_artifact: "common-ui",
			gradle_version: "2.0",
		`;
		const { coord, diagnostics } = extractEmittedCoord(input("CommonUI", body));
		expect(diagnostics).toEqual([]);
		expect(coord).toEqual({ group: "com.quest", artifact: "common-ui", version: "2.0" });
	});

	it("falls back to the bp module name when no coord fields are present", () => {
		const body = `
			name: "PINpadSDK",
			srcs: ["**/*.kt"],
		`;
		const { coord, diagnostics } = extractEmittedCoord(input("PINpadSDK", body));
		expect(coord).toEqual({ group: "", artifact: "PINpadSDK", version: null });
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("warn");
		expect(diagnostics[0]?.message).toContain("falling back");
	});

	it("emits a warn diagnostic explaining the fallback choice", () => {
		const body = `name: "OnlyName",`;
		const { diagnostics } = extractEmittedCoord(input("OnlyName", body));
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("warn");
		expect(diagnostics[0]?.message).toContain("OnlyName");
	});

	it("errors when both name and coord fields are missing", () => {
		const { coord, diagnostics } = extractEmittedCoord(input("", ""));
		expect(coord).toBeNull();
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("error");
	});

	it("emits a diagnostic for a malformed gradle_maven_coord string", () => {
		const body = `
			gradle_maven_coord: "not-a-real-coord",
		`;
		const { coord, diagnostics } = extractEmittedCoord(input("BadLib", body));
		expect(coord).toBeNull();
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("warn");
		expect(diagnostics[0]?.message).toContain("malformed");
	});

	it("accepts split form with only group + artifact (version null)", () => {
		const body = `
			gradle_group: "com.quest",
			gradle_artifact: "no-version",
		`;
		const { coord, diagnostics } = extractEmittedCoord(input("NoVer", body));
		expect(coord).toEqual({ group: "com.quest", artifact: "no-version", version: null });
		expect(diagnostics).toEqual([]);
	});

	it("errors on partial split form (artifact-only without group)", () => {
		const body = `gradle_artifact: "lonely",`;
		const { coord, diagnostics } = extractEmittedCoord(input("Lonely", body));
		expect(coord).toBeNull();
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("error");
		expect(diagnostics[0]?.message).toContain("partial");
	});

	it("ignores commented-out coord fields", () => {
		const body = `
			// gradle_maven_coord: "fake:fake:0.0",
			gradle_maven_coord: "real:lib:9.9",
		`;
		const { coord } = extractEmittedCoord(input("RealLib", body));
		expect(coord).toEqual({ group: "real", artifact: "lib", version: "9.9" });
	});
});
