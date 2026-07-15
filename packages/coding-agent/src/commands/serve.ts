/**
 * Run Oh My Pi as a local web UI server (HTTP + WebSocket).
 *
 * Thin wrapper around the launch flow that forces `mode: "serve"`.
 * Serve-specific flags: `--port <n>` (default 1357), `--host <s>` (default
 * 127.0.0.1), `--token <s>` (pin the auth token), `--no-auth` (disable auth).
 */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { parseArgs } from "../cli/args";
import { runRootCommand } from "../main";

export default class Serve extends Command {
	static description = "Run Oh My Pi as a local web UI server";
	static strict = false;

	async run(): Promise<void> {
		const parsed = parseArgs(this.argv);
		parsed.mode = "serve";
		await runRootCommand(parsed, this.argv);
	}
}
