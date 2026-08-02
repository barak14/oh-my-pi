/**
 * Slash commands listable without an agent session.
 *
 * A live session advertises a richer set over `available_commands_update` —
 * skills, extension commands and MCP prompts are all session-bound. What can
 * be resolved from a directory alone is the built-in set plus the project's
 * and user's on-disk command files, which is what the new-session composer
 * needs before a first message has created anything.
 */

import type { WorkspaceCommand } from "@omp-desktop/protocol";
import { loadSlashCommands } from "../../../extensibility/slash-commands";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "../../../slash-commands/builtin-registry";

export async function list(root: string): Promise<WorkspaceCommand[]> {
	const commands: WorkspaceCommand[] = [];
	const seen = new Set<string>();

	// Only commands with a non-TUI handler can run over a headless surface;
	// `handleTui`-only entries would resolve to nothing here.
	for (const command of BUILTIN_SLASH_COMMANDS_INTERNAL) {
		if (!command.handle || seen.has(command.name)) continue;
		seen.add(command.name);
		const hint = command.acpInputHint ?? command.inlineHint;
		commands.push({
			name: command.name,
			description: command.acpDescription ?? command.description,
			...(hint ? { hint } : {}),
			source: "builtin",
		});
	}

	for (const command of await loadSlashCommands({ cwd: root })) {
		if (seen.has(command.name)) continue;
		seen.add(command.name);
		commands.push({
			name: command.name,
			description: command.description,
			source: "file",
		});
	}

	return commands;
}
