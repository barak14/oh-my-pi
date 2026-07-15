import { describe, expect, test } from "bun:test";
import { getExtensionNameFromPath } from "@oh-my-pi/pi-coding-agent/discovery/helpers";

describe("getExtensionNameFromPath", () => {
	test("derives the package directory for the conventional src/extension.ts layout", () => {
		// Regression: the entry filename `extension` is generic, so the name must
		// come from the owning package dir. Two packages sharing this layout used
		// to collapse to the name `extension` and shadow each other (only one
		// loaded, so the loser's slash commands never registered).
		expect(getExtensionNameFromPath("/home/u/.omp/agent/extensions/team-mode-extension/src/extension.ts")).toBe(
			"team-mode-extension",
		);
		expect(getExtensionNameFromPath("/home/u/.omp/agent/extensions/notes-extension/src/extension.ts")).toBe(
			"notes-extension",
		);
	});

	test("two conventional packages no longer collide on a shared name", () => {
		const a = getExtensionNameFromPath("/x/team-mode-extension/src/extension.ts");
		const b = getExtensionNameFromPath("/x/notes-extension/src/extension.ts");
		const c = getExtensionNameFromPath("/x/swarm-extension/dist/extension.ts");
		expect(new Set([a, b, c]).size).toBe(3);
	});

	test("climbs past build/source containers (src, dist, lib, build, out, esm, cjs)", () => {
		expect(getExtensionNameFromPath("/x/my-ext/dist/extension.ts")).toBe("my-ext");
		expect(getExtensionNameFromPath("/x/my-ext/lib/index.js")).toBe("my-ext");
		expect(getExtensionNameFromPath("/x/my-ext/build/index.ts")).toBe("my-ext");
	});

	test("uses the owning directory for a generic index entry", () => {
		expect(getExtensionNameFromPath("/x/extensions/my-ext/index.ts")).toBe("my-ext");
		expect(getExtensionNameFromPath("/x/extensions/my-ext/index.js")).toBe("my-ext");
	});

	test("a meaningfully named entry file keeps its own stem", () => {
		expect(getExtensionNameFromPath("/x/extensions/cool-tool.ts")).toBe("cool-tool");
		expect(getExtensionNameFromPath("/x/my-ext/src/team-mode.ts")).toBe("team-mode");
	});

	test("normalizes Windows separators", () => {
		expect(getExtensionNameFromPath("C:\\plugins\\my-ext\\src\\extension.ts")).toBe("my-ext");
	});
});
