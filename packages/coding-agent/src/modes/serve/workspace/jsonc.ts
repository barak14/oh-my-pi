/**
 * Minimal JSONC parsing for the VS Code config files the workspace host reads
 * (`.vscode/tasks.json`, `.vscode/settings.json`, `*.code-workspace`): strip
 * `//` and block comments and trailing commas, then `JSON.parse`. String
 * contents are preserved verbatim (comment/comma scanning skips inside strings).
 */

function stripJsoncComments(raw: string): string {
	let output = "";
	let inString = false;
	let escaped = false;
	for (let index = 0; index < raw.length; index += 1) {
		const character = raw[index] as string;
		if (inString) {
			output += character;
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') {
			inString = true;
			output += character;
			continue;
		}
		if (character === "/" && raw[index + 1] === "/") {
			index += 2;
			while (index < raw.length && raw[index] !== "\n") index += 1;
			if (raw[index] === "\n") output += "\n";
			continue;
		}
		if (character === "/" && raw[index + 1] === "*") {
			index += 2;
			while (index < raw.length) {
				if (raw[index] === "\n") output += "\n";
				if (raw[index] === "*" && raw[index + 1] === "/") {
					index += 1;
					break;
				}
				index += 1;
			}
			continue;
		}
		output += character;
	}
	return output;
}

function stripTrailingCommas(raw: string): string {
	let output = "";
	let inString = false;
	let escaped = false;
	for (let index = 0; index < raw.length; index += 1) {
		const character = raw[index] as string;
		if (inString) {
			output += character;
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') {
			inString = true;
			output += character;
			continue;
		}
		if (character === ",") {
			let lookahead = index + 1;
			while (lookahead < raw.length && /\s/.test(raw[lookahead] as string)) lookahead += 1;
			if (raw[lookahead] === "}" || raw[lookahead] === "]") continue;
		}
		output += character;
	}
	return output;
}

export function parseJsonc(raw: string): unknown {
	return JSON.parse(stripTrailingCommas(stripJsoncComments(raw)));
}
