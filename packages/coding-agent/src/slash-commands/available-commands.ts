import type { AvailableCommand } from "@oh-my-pi/pi-utils/acp";
import type { SkillsSettings } from "../config/settings";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { ExtensionRunner } from "../extensibility/extensions";
import { getSkillSlashCommandName, type Skill } from "../extensibility/skills";
import { type FileSlashCommand, loadSlashCommands } from "../extensibility/slash-commands";
import { ACP_BUILTIN_RESERVED_NAMES, isAcpBuiltinShadowedName } from "./acp-builtins";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "./builtin-registry";

export type AvailableSlashCommandSource = "builtin" | "skill" | "extension" | "custom" | "mcp_prompt" | "file";

export interface InternalAvailableSlashCommand {
	name: string;
	aliases?: string[];
	description?: string;
	input?: { hint: string };
	subcommands?: Array<{ name: string; description?: string; usage?: string }>;
	source: AvailableSlashCommandSource;
}

export interface AvailableCommandsSession {
	readonly extensionRunner?: ExtensionRunner;
	readonly customCommands: ReadonlyArray<LoadedCustomCommand>;
	readonly mcpPromptCommands?: ReadonlyArray<LoadedCustomCommand>;
	readonly skills: ReadonlyArray<Skill>;
	readonly skillsSettings?: SkillsSettings;
	setSlashCommands(slashCommands: FileSlashCommand[]): void;
	sessionManager: { getCwd(): string };
}

export async function buildAvailableSlashCommands(
	session: AvailableCommandsSession,
	loadFileCommands: (cwd: string) => Promise<FileSlashCommand[]> = cwd => loadSlashCommands({ cwd }),
): Promise<InternalAvailableSlashCommand[]> {
	const commands: InternalAvailableSlashCommand[] = [];
	const seenNames = new Set<string>();
	const appendCommand = (command: InternalAvailableSlashCommand): void => {
		if (seenNames.has(command.name)) return;
		seenNames.add(command.name);
		commands.push(command);
	};

	for (const command of BUILTIN_SLASH_COMMANDS_INTERNAL) {
		if (!command.handle) continue;
		const hint = command.acpInputHint ?? command.inlineHint;
		appendCommand({
			name: command.name,
			aliases: command.aliases,
			description: command.acpDescription ?? command.description,
			input: hint ? { hint } : undefined,
			subcommands: command.subcommands,
			source: "builtin",
		});
	}

	if (session.skillsSettings?.enableSkillCommands) {
		for (const skill of session.skills) {
			appendCommand({
				name: getSkillSlashCommandName(skill),
				description: skill.description || `Run ${skill.name} skill`,
				input: { hint: "arguments" },
				source: "skill",
			});
		}
	}

	const runner = session.extensionRunner;
	if (runner) {
		for (const command of runner.getRegisteredCommands(ACP_BUILTIN_RESERVED_NAMES)) {
			if (isAcpBuiltinShadowedName(command.name)) continue;
			appendCommand({
				name: command.name,
				description: command.description ?? "(extension command)",
				input: { hint: "arguments" },
				source: "extension",
			});
		}
	}

	for (const command of session.customCommands) {
		const source: AvailableSlashCommandSource = command.path?.startsWith("mcp:") ? "mcp_prompt" : "custom";
		appendCommand({
			name: command.command.name,
			description: command.command.description,
			input: { hint: "arguments" },
			source,
		});
	}

	const fileCommands = await loadFileCommands(session.sessionManager.getCwd());
	session.setSlashCommands(fileCommands);
	for (const command of fileCommands) {
		appendCommand({ name: command.name, description: command.description, source: "file" });
	}

	return commands;
}

/**
 * How long a cached advertisement keeps serving before the on-disk command
 * files are re-scanned.
 *
 * Every other source feeding {@link buildAvailableSlashCommands} announces its
 * own changes through the session's command-metadata signal, so those
 * invalidate the cache immediately. File commands have no change feed — the
 * previous behaviour picked up edits only because it re-scanned on every
 * request — so they get a short expiry instead. Sub-second staleness is
 * invisible to someone editing a command file; unbounded rebuilds are not.
 */
const FILE_COMMAND_REFRESH_MS = 1_000;

/**
 * Per-session memo for {@link buildAvailableSlashCommands}.
 *
 * Rebuilding is not cheap: it re-scans the workspace for on-disk command files
 * and re-materializes the entire advertisement (~20 KB once serialized).
 * `get_available_commands` is a client-driven RPC, so a client that asks in a
 * render loop turns that into hundreds of filesystem scans per second and
 * saturates the host's main thread — one observed desktop client issued ~855
 * requests/second, pinning a core and churning ~1 GB/min through the allocator.
 *
 * The cache makes repeat advertisements free and collapses concurrent callers
 * onto a single in-flight build, so a misbehaving client costs one rebuild per
 * {@link FILE_COMMAND_REFRESH_MS} instead of one per request.
 *
 * The returned array is shared between callers and MUST be treated as
 * read-only.
 */
export class AvailableSlashCommandsCache {
	readonly #session: AvailableCommandsSession;
	readonly #loadFileCommands: ((cwd: string) => Promise<FileSlashCommand[]>) | undefined;
	#entry: { commands: InternalAvailableSlashCommand[]; cwd: string; builtAt: number } | undefined;
	#inFlight: Promise<InternalAvailableSlashCommand[]> | undefined;
	/** Bumped by {@link invalidate} so a build started before it cannot publish a stale entry. */
	#generation = 0;

	constructor(session: AvailableCommandsSession, loadFileCommands?: (cwd: string) => Promise<FileSlashCommand[]>) {
		this.#session = session;
		this.#loadFileCommands = loadFileCommands;
	}

	/** Drop the memo; the next {@link get} rebuilds from scratch. */
	invalidate(): void {
		this.#entry = undefined;
		this.#inFlight = undefined;
		this.#generation++;
	}

	get(): Promise<InternalAvailableSlashCommand[]> {
		// A cwd change (`/move`, session switch) swaps the whole file-command set,
		// so it invalidates just as surely as an explicit signal.
		const cwd = this.#session.sessionManager.getCwd();
		const entry = this.#entry;
		if (entry && entry.cwd === cwd && Date.now() - entry.builtAt < FILE_COMMAND_REFRESH_MS) {
			return Promise.resolve(entry.commands);
		}
		const inFlight = this.#inFlight;
		if (inFlight) return inFlight;

		const generation = this.#generation;
		const build: Promise<InternalAvailableSlashCommand[]> = (
			this.#loadFileCommands
				? buildAvailableSlashCommands(this.#session, this.#loadFileCommands)
				: buildAvailableSlashCommands(this.#session)
		)
			.then(commands => {
				if (generation === this.#generation) this.#entry = { commands, cwd, builtAt: Date.now() };
				return commands;
			})
			.finally(() => {
				if (this.#inFlight === build) this.#inFlight = undefined;
			});
		this.#inFlight = build;
		return build;
	}
}

export function toAcpAvailableCommands(commands: readonly InternalAvailableSlashCommand[]): AvailableCommand[] {
	return commands.map(command => ({
		name: command.name,
		description: command.description ?? "",
		input: command.input,
	}));
}
