/**
 * Walks up from a workspace cwd to the nearest directory containing
 * `settings.gradle` or `settings.gradle.kts`.
 */

import * as path from "node:path";

const CANDIDATES: readonly string[] = ["settings.gradle", "settings.gradle.kts"];

export async function discoverGradleSettingsRoot(cwd: string): Promise<string | null> {
	let dir = path.resolve(cwd);
	while (true) {
		for (const name of CANDIDATES) {
			if (await Bun.file(path.join(dir, name)).exists()) return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}
