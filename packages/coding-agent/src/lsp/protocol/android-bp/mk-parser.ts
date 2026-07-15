/**
 * Android.mk (GNU Make) heuristic reader.
 *
 * Not a real Make parser; it doesn't expand variables, evaluate
 * conditionals, or handle includes. Extracts `LOCAL_MODULE := <name>`
 * assignments and pairs each with the next `include $(BUILD_<TYPE>)`
 * directive. Multi-module files use `include $(CLEAR_VARS)` between
 * modules; we reset state on each CLEAR_VARS.
 *
 */

import type { MkFile, MkModule } from "./types";

const LOCAL_MODULE_RE = /^\s*LOCAL_MODULE\s*:=\s*(\S+)/;
const BUILD_RE = /^\s*include\s+\$\(BUILD_(\w+)\)/;
const CLEAR_VARS_RE = /^\s*include\s+\$\(CLEAR_VARS\)/;

export function parseAndroidMk(source: string, path?: string): MkFile {
	const modules: MkModule[] = [];
	const lines = source.split("\n");

	let pendingName = "";
	let pendingLine = 0;
	let pendingCol = 0;

	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i] ?? "";
		// Strip trailing comments before matching (Make uses `#`).
		const line = raw.replace(/(?<!\\)#.*$/, "");

		if (CLEAR_VARS_RE.test(line)) {
			pendingName = "";
			pendingLine = 0;
			pendingCol = 0;
			continue;
		}

		const m = LOCAL_MODULE_RE.exec(line);
		if (m) {
			pendingName = m[1] ?? "";
			pendingLine = i + 1;
			pendingCol = line.indexOf("LOCAL_MODULE") + 1;
			continue;
		}

		const b = BUILD_RE.exec(line);
		if (b && pendingName) {
			modules.push({
				name: pendingName,
				buildType: b[1] ?? "",
				line: pendingLine,
				col: pendingCol,
			});
			pendingName = "";
			pendingLine = 0;
			pendingCol = 0;
		}
	}

	return { path, modules };
}
