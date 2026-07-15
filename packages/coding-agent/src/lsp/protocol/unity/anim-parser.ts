import * as fs from "node:fs";
import * as readline from "node:readline";
import type { UnityAnimationParseResult } from "./types";

const EVENTS_KEY = /^(\s*)m_Events:\s*$/;
const FUNCTION_KEY = /^\s*(?:-\s*)?functionName:\s*(.*)$/;

function scalar(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1);
	}
	return trimmed;
}

function indentation(line: string): number {
	let count = 0;
	while (count < line.length && line.charCodeAt(count) === 32) count++;
	return count;
}

class AnimationParser {
	#file: string;
	#events: UnityAnimationParseResult["events"] = [];
	#sawFirstLine = false;
	#validHeader = false;
	#eventsIndent: number | null = null;

	constructor(file: string) {
		this.#file = file;
	}

	push(rawLine: string, lineNumber: number): void {
		const line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, "") : rawLine;
		if (!this.#sawFirstLine) {
			this.#sawFirstLine = true;
			this.#validHeader = line.startsWith("%YAML");
			if (!this.#validHeader) return;
		}
		if (!this.#validHeader) return;

		const events = line.match(EVENTS_KEY);
		if (events) {
			this.#eventsIndent = events[1]?.length ?? 0;
			return;
		}
		if (this.#eventsIndent === null) return;
		const indent = indentation(line);
		if (
			line.trim().length > 0 &&
			(indent < this.#eventsIndent || (indent === this.#eventsIndent && !line.trimStart().startsWith("-")))
		) {
			this.#eventsIndent = null;
			return;
		}
		const rawFunction = line.match(FUNCTION_KEY)?.[1];
		if (rawFunction === undefined) return;
		const functionName = scalar(rawFunction);
		if (functionName.length > 0) this.#events.push({ file: this.#file, functionName, line: lineNumber });
	}

	finish(): UnityAnimationParseResult {
		if (this.#sawFirstLine && this.#validHeader) return { events: this.#events, diagnostics: [] };
		return {
			events: this.#events,
			diagnostics: [
				{
					severity: "warning",
					file: this.#file,
					message: "binary serialization — enable Force Text in Editor settings",
				},
			],
		};
	}
}

function* linesFromText(text: string): Generator<string> {
	let start = 0;
	for (let i = 0; i <= text.length; i++) {
		if (i !== text.length && text.charCodeAt(i) !== 10) continue;
		const end = i > start && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
		yield text.slice(start, end);
		start = i + 1;
	}
}

export function parseUnityAnimation(text: string, file: string): UnityAnimationParseResult {
	const parser = new AnimationParser(file);
	let line = 1;
	for (const value of linesFromText(text)) parser.push(value, line++);
	return parser.finish();
}

export async function parseUnityAnimationFile(absolutePath: string, file: string): Promise<UnityAnimationParseResult> {
	const parser = new AnimationParser(file);
	const input = fs.createReadStream(absolutePath, { encoding: "utf8" });
	const lines = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
	let line = 1;
	for await (const value of lines) parser.push(value, line++);
	return parser.finish();
}
