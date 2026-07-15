/**
 * Walks up from a source path to the nearest `build.gradle` /
 * `build.gradle.kts` ancestor.
 *
 * Stops at the filesystem root or at `settingsRoot` (whichever comes
 * first), so we don't escape the Gradle project boundary.
 */

import * as path from "node:path";

const CANDIDATES: readonly string[] = ["build.gradle", "build.gradle.kts"];

export async function findNearestBuildFile(absSourcePath: string, settingsRoot: string | null): Promise<string | null> {
	let dir = path.resolve(path.dirname(absSourcePath));
	const stop = settingsRoot !== null ? path.resolve(settingsRoot) : null;
	while (true) {
		for (const name of CANDIDATES) {
			const candidate = path.join(dir, name);
			if (await Bun.file(candidate).exists()) return candidate;
		}
		if (stop !== null && dir === stop) return null;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}
