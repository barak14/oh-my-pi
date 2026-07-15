/**
 * `init.rc` parser — extract `service <name> <command>` blocks from Android
 * init scripts.
 *
 * Init scripts are simple line-oriented config files. Grammar pieces we
 * care about:
 *
 *   - `service <name> <command>` — opens a block whose body is indented
 *     options (`class`, `user`, `group`, `capabilities`, `socket`,
 *     `writepid`, `oneshot`, `disabled`, `seclabel`, `onrestart`,
 *     `ioprio`, …).
 *   - The block ends at the next *top-level* directive (`service`, `on `,
 *     `import`) or a blank line.
 *   - `#` starts a comment; trim before parsing.
 *   - Trailing `\` continues to the next line.
 *
 * Pure function: string → typed AST. No I/O.
 */

import type { InitRcParseResult, ParseDiagnostic, ServiceDefinition } from "./types";

const TOP_LEVEL_DIRECTIVES: ReadonlySet<string> = new Set(["service", "on", "import"]);

/** Strip a `#`-style trailing comment. init.rc directives don't use string literals so a straight slice is enough. */
function stripComment(line: string): string {
	const idx = line.indexOf("#");
	return idx === -1 ? line : line.slice(0, idx);
}

/** Tokenise a stripped line into whitespace-separated tokens, preserving order. */
function tokenise(line: string): string[] {
	return line
		.trim()
		.split(/\s+/)
		.filter(t => t.length > 0);
}

/** True when `line` (already stripped of comments) starts a top-level directive. */
function isTopLevelOpener(line: string): boolean {
	if (line.length === 0) return false;
	if (/^\s/.test(line)) return false;
	const head = line.trimStart().split(/\s+/, 1)[0];
	return head !== undefined && TOP_LEVEL_DIRECTIVES.has(head);
}

interface LogicalLine {
	text: string;
	line: number;
}

function joinContinuations(rawLines: string[]): LogicalLine[] {
	const logical: LogicalLine[] = [];
	let buffer = "";
	let bufferLine = 0;
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i] ?? "";
		if (raw.endsWith("\\")) {
			if (buffer.length === 0) bufferLine = i + 1;
			buffer += raw.slice(0, -1);
			continue;
		}
		if (buffer.length > 0) {
			logical.push({ text: buffer + raw, line: bufferLine });
			buffer = "";
			bufferLine = 0;
		} else {
			logical.push({ text: raw, line: i + 1 });
		}
	}
	if (buffer.length > 0) {
		logical.push({ text: buffer, line: bufferLine });
	}
	return logical;
}

/**
 * Parse an init.rc file's text into the list of service definitions it
 * declares. Other top-level directives (`on …`, `import …`) are skipped.
 *
 * `file` is the workspace-relative path used to label diagnostics; the
 * parser itself performs no I/O.
 */
export function parseInitRc(text: string, file: string): InitRcParseResult {
	const services: ServiceDefinition[] = [];
	const diagnostics: ParseDiagnostic[] = [];
	const logical = joinContinuations(text.split("\n"));

	let i = 0;
	while (i < logical.length) {
		const entry = logical[i];
		if (!entry) {
			i++;
			continue;
		}
		const { text: rawLine, line } = entry;
		const stripped = stripComment(rawLine);
		if (stripped.trim().length === 0) {
			i++;
			continue;
		}
		const tokens = tokenise(stripped);
		if (tokens.length === 0) {
			i++;
			continue;
		}
		if (tokens[0] !== "service" || /^\s/.test(stripped)) {
			i++;
			continue;
		}

		if (tokens.length < 3) {
			diagnostics.push({
				severity: "warning",
				file,
				line,
				message: `service line missing name or command: '${stripped.trim()}'`,
			});
			i++;
			continue;
		}
		const name = tokens[1] ?? "";
		const binary = tokens[2] ?? "";
		const args = tokens.slice(3);

		const def: ServiceDefinition = {
			name,
			binary,
			args,
			line,
			classes: [],
			groups: [],
			capabilities: [],
			rawOptions: new Map(),
		};

		// Consume body until next top-level directive or blank line.
		i++;
		while (i < logical.length) {
			const body = logical[i];
			if (!body) {
				i++;
				continue;
			}
			const bodyStripped = stripComment(body.text);
			if (bodyStripped.trim().length === 0) {
				i++;
				break;
			}
			if (isTopLevelOpener(bodyStripped)) break;
			const bodyTokens = tokenise(bodyStripped);
			if (bodyTokens.length === 0) {
				i++;
				continue;
			}
			const directive = bodyTokens[0] ?? "";
			const rest = bodyTokens.slice(1);
			switch (directive) {
				case "class":
					def.classes.push(...rest);
					break;
				case "user":
					if (rest.length > 0 && rest[0] !== undefined) def.user = rest[0];
					break;
				case "group":
					def.groups.push(...rest);
					break;
				case "capabilities":
					def.capabilities.push(...rest);
					break;
				default: {
					const existing = def.rawOptions.get(directive) ?? [];
					existing.push(rest.join(" "));
					def.rawOptions.set(directive, existing);
				}
			}
			i++;
		}

		services.push(def);
	}

	return { services, diagnostics };
}
