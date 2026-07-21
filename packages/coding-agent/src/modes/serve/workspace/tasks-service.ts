import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { TaskDef } from "@omp-desktop/protocol";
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
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${prefix}: task must be an object`);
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
		if (!object.args.every(argument => typeof argument === "string"))
			throw new Error(`${prefix}: args must be strings`);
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

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function readOptional(filePath: string, label: string, errors: string[]): Promise<string | null> {
	try {
		return await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (!hasCode(error, "ENOENT")) errors.push(`${label}: ${errorMessage(error)}`);
		return null;
	}
}

/** Map a conventional task name onto a run group so the default-build shortcut can find it. */
function nameGroup(name: string): TaskDef["group"] | undefined {
	if (name === "test") return "test";
	if (name === "build") return "build";
	return undefined;
}

/** Pick the package-manager binary for `run` scripts from the lockfile present at the root. */
async function detectPackageManager(root: string): Promise<string> {
	if ((await fileExists(path.join(root, "bun.lock"))) || (await fileExists(path.join(root, "bun.lockb"))))
		return "bun";
	if (await fileExists(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
	if (await fileExists(path.join(root, "yarn.lock"))) return "yarn";
	return "npm";
}

async function detectNpm(root: string, errors: string[]): Promise<TaskDef[]> {
	const raw = await readOptional(path.join(root, "package.json"), "package.json", errors);
	if (raw === null) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		errors.push(`package.json: ${errorMessage(error)}`);
		return [];
	}
	const scripts = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).scripts : undefined;
	if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return [];
	const pm = await detectPackageManager(root);
	const tasks: TaskDef[] = [];
	for (const [name, body] of Object.entries(scripts)) {
		if (typeof body !== "string") continue;
		const group = nameGroup(name);
		tasks.push({
			label: `${pm}: ${name}`,
			type: "process",
			command: pm,
			args: ["run", name],
			...(group ? { group } : {}),
			source: "npm",
		});
	}
	return tasks;
}

const CARGO_SUBCOMMANDS: { sub: string; group?: TaskDef["group"] }[] = [
	{ sub: "build", group: "build" },
	{ sub: "test", group: "test" },
	{ sub: "check" },
	{ sub: "run" },
	{ sub: "clippy" },
];

async function detectCargo(root: string): Promise<TaskDef[]> {
	if (!(await fileExists(path.join(root, "Cargo.toml")))) return [];
	return CARGO_SUBCOMMANDS.map(({ sub, group }) => ({
		label: `cargo ${sub}`,
		type: "process" as const,
		command: "cargo",
		args: [sub],
		...(group ? { group } : {}),
		source: "cargo" as const,
	}));
}

/**
 * Collect target names from a Makefile. Target lines start in column 0 and hold
 * a `name:` before the recipe; variable assignments (`X := y`), pattern rules
 * (`%.o`), `.PHONY`-style specials, and computed names (`$(x)`) are skipped.
 */
export function parseMakeTargets(content: string): string[] {
	const targets: string[] = [];
	const seen = new Set<string>();
	for (const line of content.split("\n")) {
		const first = line[0];
		if (first === undefined || first === "\t" || first === " " || first === "#" || first === ".") continue;
		const colon = line.indexOf(":");
		if (colon <= 0 || line[colon + 1] === "=") continue;
		for (const name of line.slice(0, colon).trim().split(/\s+/)) {
			if (name.length === 0 || name.includes("%") || name.includes("$") || seen.has(name)) continue;
			seen.add(name);
			targets.push(name);
		}
	}
	return targets;
}

const MAKE_FILES = ["Makefile", "makefile", "GNUmakefile"];

async function detectMake(root: string, errors: string[]): Promise<TaskDef[]> {
	for (const name of MAKE_FILES) {
		const content = await readOptional(path.join(root, name), name, errors);
		if (content === null) continue;
		return parseMakeTargets(content).map(target => {
			const group = nameGroup(target);
			return {
				label: `make ${target}`,
				type: "process" as const,
				command: "make",
				args: [target],
				...(group ? { group } : {}),
				source: "make" as const,
			};
		});
	}
	return [];
}

const JUST_KEYWORDS = new Set(["set", "export", "alias", "import", "mod"]);
const JUST_RECIPE_HEAD = /^@?([a-zA-Z][\w-]*)/;

/**
 * Collect recipe names from a justfile. Recipe headers start in column 0 as
 * `name params: deps`; assignments (`x := y`), settings/aliases/imports, and
 * `_`-prefixed recipes (hidden from `just --list`) are skipped.
 */
export function parseJustRecipes(content: string): string[] {
	const recipes: string[] = [];
	const seen = new Set<string>();
	for (const line of content.split("\n")) {
		const first = line[0];
		if (first === undefined || first === " " || first === "\t" || first === "#") continue;
		const colon = line.indexOf(":");
		if (colon <= 0 || line[colon + 1] === "=") continue;
		const match = JUST_RECIPE_HEAD.exec(line.slice(0, colon).trimStart());
		if (!match) continue;
		const name = match[1];
		if (JUST_KEYWORDS.has(name) || seen.has(name)) continue;
		seen.add(name);
		recipes.push(name);
	}
	return recipes;
}

const JUST_FILES = ["justfile", "Justfile", ".justfile"];

async function detectJust(root: string, errors: string[]): Promise<TaskDef[]> {
	for (const name of JUST_FILES) {
		const content = await readOptional(path.join(root, name), name, errors);
		if (content === null) continue;
		return parseJustRecipes(content).map(recipe => {
			const group = nameGroup(recipe);
			return {
				label: `just ${recipe}`,
				type: "process" as const,
				command: "just",
				args: [recipe],
				...(group ? { group } : {}),
				source: "just" as const,
			};
		});
	}
	return [];
}

export async function list(
	root: string,
	agentDir: string = getAgentDir(),
): Promise<{ tasks: TaskDef[]; errors: string[] }> {
	const errors: string[] = [];
	const auto: TaskDef[] = [
		...(await detectNpm(root, errors)),
		...(await detectCargo(root)),
		...(await detectMake(root, errors)),
		...(await detectJust(root, errors)),
	];
	const workspace: TaskDef[] = [];
	await appendTasksFromFile(resolveInside(root, ".vscode/tasks.json"), "workspace", workspace, errors);
	const user: TaskDef[] = [];
	await appendTasksFromFile(path.join(agentDir, "tasks.json"), "user", user, errors);

	// Merge with the omp-native (user) file as the override layer: a Map keyed by
	// label keeps each task at its first-seen (display) position while later
	// layers overwrite the definition, so a user or workspace task shadows an
	// auto-detected one that shares its label.
	const byLabel = new Map<string, TaskDef>();
	for (const task of [...auto, ...workspace, ...user]) byLabel.set(task.label, task);
	return { tasks: [...byLabel.values()], errors };
}
