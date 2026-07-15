import { $which } from "@oh-my-pi/pi-utils";
import * as orphanScan from "../../lsp/graph/orphan-scan";
import { theme } from "../../modes/theme/theme";
import type { DoctorCheck } from "./types";

export async function runDoctorChecks(): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];

	// Check external tools
	const tools = [
		{ name: "sd", description: "Find-replace" },
		{ name: "sg", description: "AST-grep" },
		{ name: "git", description: "Version control" },
	];

	for (const tool of tools) {
		const path = $which(tool.name);
		checks.push({
			name: tool.name,
			status: path ? "ok" : "warning",
			message: path ? `Found at ${path}` : `${tool.description} not found - some features may be limited`,
		});
	}

	// Check API keys
	const apiKeys = [
		{ name: "ANTHROPIC_API_KEY", description: "Anthropic API" },
		{ name: "OPENAI_API_KEY", description: "OpenAI API" },
		{ name: "EXA_API_KEY", description: "Exa search" },
	];

	for (const key of apiKeys) {
		const hasKey = !!Bun.env[key.name];
		checks.push({
			name: key.name,
			status: hasKey ? "ok" : "warning",
			message: hasKey ? "Configured" : `Not set - ${key.description} unavailable`,
		});
	}

	// Check graphify watcher PID files / orphan watcher processes (R-A7-6).
	for (const row of await runGraphifyWatchersCheck()) checks.push(row);

	return checks;
}

/**
 * Inspect `getGraphifyWatchDir()` for stale PID files and scan `/proc`
 * for `graphify watch` processes that no PID file references. Read-only;
 * doctor surfaces a kill recipe but never terminates anything itself.
 *
 * Emits one DoctorCheck row per PID file plus one per orphan process.
 * When neither is present, emits a single `ok` row.
 */
export async function runGraphifyWatchersCheck(): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const tracked = new Set<number>();

	let pidFiles: orphanScan.PidFileEntry[] = [];
	try {
		pidFiles = await orphanScan.enumeratePidFiles();
	} catch (err) {
		checks.push({
			name: "graphify-watch:pid-dir",
			status: "warning",
			message: `Could not enumerate graphify-watch PID directory: ${(err as Error).message}`,
		});
	}

	for (const entry of pidFiles) {
		if (!entry.contents) {
			checks.push({
				name: `graphify-watch:malformed:${entry.path}`,
				status: "warning",
				message: `Malformed PID file ${entry.path}. Remove with: rm ${entry.path}`,
			});
			continue;
		}
		const { pid, cwd } = entry.contents;
		tracked.add(pid);
		const alive = orphanScan.isPidAlive(pid);
		const cwdExists = await orphanScan.pathExists(cwd);
		if (!alive) {
			checks.push({
				name: `graphify-watch:stale:${pid}`,
				status: "warning",
				message:
					`Stale PID file ${entry.path} (pid ${pid} not running). ` +
					`OMP reclaims orphaned slots on next session start; to remove now: rm ${entry.path}`,
			});
		} else if (!cwdExists) {
			checks.push({
				name: `graphify-watch:cwd-missing:${pid}`,
				status: "warning",
				message:
					`graphify watch pid ${pid} is alive but its cwd ${cwd} no longer exists. ` +
					`Kill orphan: kill ${pid} && rm ${entry.path}`,
			});
		} else {
			checks.push({
				name: `graphify-watch:tracked:${pid}`,
				status: "ok",
				message: `Tracked watcher pid ${pid} for ${cwd}`,
			});
		}
	}

	const procSupported = await orphanScan.procScanSupported();
	if (!procSupported) {
		checks.push({
			name: "graphify-watch:process-scan",
			status: "ok",
			message: "Process scan unsupported on this platform; relying on PID-file enumeration only.",
		});
	} else {
		try {
			const orphans = await orphanScan.scanGraphifyWatchProcesses(tracked);
			for (const orphan of orphans) {
				checks.push({
					name: `graphify-watch:orphan:${orphan.pid}`,
					status: "warning",
					message:
						`Untracked graphify watch process pid ${orphan.pid} (${orphan.cmdline}). ` +
						`Kill orphan: kill ${orphan.pid}`,
				});
			}
		} catch (err) {
			checks.push({
				name: "graphify-watch:process-scan",
				status: "warning",
				message: `graphify-watch process scan failed: ${(err as Error).message}`,
			});
		}
	}

	if (checks.length === 0) {
		checks.push({
			name: "graphify-watch",
			status: "ok",
			message: "No graphify watchers managed or orphaned.",
		});
	}

	return checks;
}

export function formatDoctorResults(checks: DoctorCheck[]): string {
	// Note: This function returns plain text without theming as it may be called outside TUI context.
	// For TUI usage, the plugin CLI handler applies theme colors.
	const lines: string[] = ["System Health Check", "=".repeat(40), ""];

	for (const check of checks) {
		const icon =
			check.status === "ok"
				? theme.status.enabled
				: check.status === "warning"
					? theme.status.warning
					: theme.status.error;
		lines.push(`${icon} ${check.name}: ${check.message}`);
	}

	const errors = checks.filter(c => c.status === "error").length;
	const warnings = checks.filter(c => c.status === "warning").length;

	lines.push("");
	lines.push(`Summary: ${checks.length - errors - warnings} ok, ${warnings} warnings, ${errors} errors`);

	return lines.join("\n");
}
