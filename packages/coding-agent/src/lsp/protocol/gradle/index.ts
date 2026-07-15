/**
 * Composer for the workspace-level Gradle index.
 *
 * Discovers the settings root, parses `settings.gradle*` `include()`
 * entries, derives each module's `projectDir` from the colon path
 * (applying `project().projectDir` overrides defensively), and probes
 * each derived dir for a `build.gradle` / `build.gradle.kts` file.
 */

import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { discoverGradleSettingsRoot } from "./discover-settings-root";
import { parseGradleSettings } from "./settings-parser";
import type { GradleDiagnostic, GradleIndex, GradleModule } from "./types";

const SETTINGS_FILES: readonly string[] = ["settings.gradle", "settings.gradle.kts"];
const BUILD_FILES: readonly string[] = ["build.gradle", "build.gradle.kts"];

export async function buildGradleIndex(cwd: string): Promise<GradleIndex> {
	const settingsRoot = await discoverGradleSettingsRoot(cwd);
	if (settingsRoot === null) {
		const diagnostics: GradleDiagnostic[] = [
			{
				severity: "warn",
				file: cwd,
				line: 0,
				message: "No settings.gradle/settings.gradle.kts found above cwd; Gradle index empty.",
			},
		];
		return { settingsRoot: null, modules: new Map(), diagnostics };
	}

	const { file: settingsFile, text } = await readSettingsFile(settingsRoot);
	const parsed = parseGradleSettings(text, settingsFile);
	const modules = new Map<string, GradleModule>();
	const diagnostics: GradleDiagnostic[] = [...parsed.diagnostics];

	for (const include of parsed.includes) {
		const override = parsed.projectDirOverrides.get(include.name);
		const projectDir = override
			? path.resolve(settingsRoot, override)
			: path.join(settingsRoot, ...include.name.replace(/^:/, "").split(":"));
		const buildFile = await probeBuildFile(projectDir);
		if (modules.has(include.name)) {
			diagnostics.push({
				severity: "warn",
				file: settingsFile,
				line: include.line,
				message: `Duplicate include for ${include.name}; later entry ignored.`,
			});
			continue;
		}
		modules.set(include.name, {
			name: include.name,
			projectDir,
			buildFile,
			declared: true,
		});
	}

	return { settingsRoot, modules, diagnostics };
}

async function readSettingsFile(settingsRoot: string): Promise<{ file: string; text: string }> {
	for (const name of SETTINGS_FILES) {
		const file = path.join(settingsRoot, name);
		try {
			const text = await Bun.file(file).text();
			return { file, text };
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}
	// discoverGradleSettingsRoot guarantees one exists; treat as empty if race.
	return { file: path.join(settingsRoot, "settings.gradle"), text: "" };
}

async function probeBuildFile(projectDir: string): Promise<string | null> {
	for (const name of BUILD_FILES) {
		const candidate = path.join(projectDir, name);
		if (await Bun.file(candidate).exists()) return candidate;
	}
	return null;
}
