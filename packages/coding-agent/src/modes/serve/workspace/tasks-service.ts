import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { TaskDef } from "@omp-desktop/protocol";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { resolveInside } from "./paths";

type TaskSource = TaskDef["source"];

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

function hasCode(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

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

function parseJsonc(raw: string): unknown {
	return JSON.parse(stripTrailingCommas(stripJsoncComments(raw)));
}

function taskObject(value: unknown, prefix: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${prefix}: task must be an object`);
	return value as Record<string, unknown>;
}

function parseGroup(value: unknown, prefix: string): TaskDef["group"] | undefined {
	if (value === undefined) return undefined;
	let kind: unknown;
	if (typeof value === "string") kind = value;
	else if (value && typeof value === "object" && !Array.isArray(value)) kind = (value as Record<string, unknown>).kind;
	else throw new Error(`${prefix}: group must be a string or object`);
	if (kind === undefined || typeof kind !== "string" || kind.length === 0) return undefined;
	if (kind === "build" || kind === "test") return kind;
	throw new Error(`${prefix}: unsupported group ${JSON.stringify(kind)}`);
}

function parseTask(value: unknown, source: TaskSource, index: number): TaskDef {
	const prefix = `${source} task #${index + 1}`;
	const object = taskObject(value, prefix);
	const type = object.type;
	if (typeof type !== "string") throw new Error(`${prefix}: missing type`);
	if (type !== "shell" && type !== "process") throw new Error(`${prefix}: unsupported type ${JSON.stringify(type)}`);
	const label = object.label;
	if (typeof label !== "string" || label.length === 0) throw new Error(`${prefix}: missing label`);
	const command = object.command;
	if (typeof command !== "string" || command.length === 0) throw new Error(`${prefix}: missing command`);

	let args: string[] | undefined;
	if (object.args !== undefined) {
		if (!Array.isArray(object.args)) throw new Error(`${prefix}: args must be an array`);
		if (!object.args.every(argument => typeof argument === "string")) throw new Error(`${prefix}: args must be strings`);
		args = object.args as string[];
	}
	let cwd: string | undefined;
	if (object.cwd !== undefined) {
		if (typeof object.cwd !== "string") throw new Error(`${prefix}: cwd must be a string`);
		cwd = object.cwd;
	}
	let env: Record<string, string> | undefined;
	if (object.env !== undefined) {
		if (!object.env || typeof object.env !== "object" || Array.isArray(object.env)) {
			throw new Error(`${prefix}: env must be an object`);
		}
		const parsedEnv: Record<string, string> = {};
		for (const [name, value] of Object.entries(object.env)) {
			if (typeof value !== "string") throw new Error(`${prefix}: env values must be strings`);
			parsedEnv[name] = value;
		}
		if (Object.keys(parsedEnv).length > 0) env = parsedEnv;
	}
	const group = parseGroup(object.group, prefix);
	return {
		label,
		type,
		command,
		...(args ? { args } : {}),
		...(cwd !== undefined ? { cwd } : {}),
		...(env ? { env } : {}),
		...(group ? { group } : {}),
		source,
	};
}

async function appendTasksFromFile(
	filePath: string,
	source: TaskSource,
	tasks: TaskDef[],
	errors: string[],
): Promise<void> {
	let raw: string;
	try {
		raw = await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (!hasCode(error, "ENOENT")) errors.push(`${source} tasks.json: ${errorMessage(error)}`);
		return;
	}
	let parsed: unknown;
	try {
		parsed = parseJsonc(raw);
	} catch (error) {
		errors.push(`${source} tasks.json: ${errorMessage(error)}`);
		return;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("tasks" in parsed)) return;
	const entries = (parsed as Record<string, unknown>).tasks;
	if (!Array.isArray(entries)) {
		errors.push(`${source} tasks: tasks must be an array`);
		return;
	}
	for (let index = 0; index < entries.length; index += 1) {
		try {
			tasks.push(parseTask(entries[index], source, index));
		} catch (error) {
			errors.push(errorMessage(error));
		}
	}
}

export async function list(root: string): Promise<{ tasks: TaskDef[]; errors: string[] }> {
	const tasks: TaskDef[] = [];
	const errors: string[] = [];
	await appendTasksFromFile(resolveInside(root, ".vscode/tasks.json"), "workspace", tasks, errors);
	await appendTasksFromFile(path.join(getAgentDir(), "tasks.json"), "user", tasks, errors);
	return { tasks, errors };
}
