/**
 * Parser + dispatch helper for the leading `@<agent-name>` directive in a
 * user prompt.
 *
 * ## Integration seam
 *
 * The integration site is `AgentSession.prompt()` in
 * `src/session/agent-session.ts`, between slash-command expansion and the
 * normal user-message construction (right after `expandedText` is produced
 * and after the `isStreaming` short-circuit).
 *
 * Why that seam:
 * - It is the only entry point where the user's first message lands AFTER
 *   slash-command expansion (so `/foo` does not collide with `@foo`) but
 *   BEFORE the model loop is engaged. Earlier (`sdk.createAgentSession`)
 *   would intercept before agent discovery has refreshed; later (inside the
 *   agent loop) would force every dispatch through a tool-call ceremony.
 * - `discoverAgents(this.cwd)` is cheap (it walks at most a few directories)
 *   and is already invoked inside `TaskTool.execute()`, so the parse-time
 *   discovery does not introduce a new I/O surface.
 *
 * Only `agent-session.ts` is modified. The dispatch path reuses the existing
 * `task` tool's public `execute(...)` surface — `tools/task.ts` (imported as
 * `task/index.ts`) is not touched. Recursion-depth enforcement therefore
 * lives in `task/executor.ts` exactly as it does for explicit `task` tool
 * calls; permission inheritance comes from the agent definition (the
 * sub-agent's `tools` allowlist), never from the parent.
 *
 * ## Parsing rules
 *
 * - `@<name>` MUST be at the start of the prompt (after optional leading
 *   space/tab). Mid-prompt `@name` is NOT a match — that avoids false
 *   positives such as `see @joe about this`.
 * - `<name>` is matched ONLY against `knownAgents`. An `@unknown-name`
 *   prefix returns `null`; the prompt then falls through unchanged.
 * - Allowed name characters: alphanumeric, `-`, `_` — matches OMP discovery
 *   conventions in `task/discovery.ts`.
 * - Name match is **case-sensitive**: OMP discovery is case-sensitive on
 *   Linux filesystems, so `@Plan` does not equal `@plan`.
 * - The single character between `@name` and the body MUST be one of
 *   ` ` / `\t` / `\n` / `:` (or end-of-string). Any other terminator (e.g.
 *   `.`, `@`) means the candidate ended at a non-separator, so the lookup
 *   fails and the prompt passes through.
 * - A whitespace-only body after the separator collapses to `rest === ""`
 *   so `@plan`, `@plan   `, and `@plan:\n` all yield the same empty body.
 */

import type { TaskItem, TaskParams } from "./types";

export interface AtAgentMatch {
	/** Matched agent name (verbatim — case preserved). */
	agent: string;
	/** Prompt body after stripping `@<name>` and the trailing separator. */
	rest: string;
}

const PREFIX_RE = /^[ \t]*@([A-Za-z0-9_-]+)/;

/**
 * Parse a user prompt for a leading `@<agent-name>` directive.
 *
 * Returns the matched agent + body when the prompt opens with `@<name>` for
 * a `<name>` present in `knownAgents`. Returns `null` otherwise — including
 * when `<name>` is unknown — so callers can pass the prompt through
 * unchanged.
 */
export function parseAtAgent(text: string, knownAgents: ReadonlySet<string>): AtAgentMatch | null {
	const match = PREFIX_RE.exec(text);
	if (!match) return null;
	const name = match[1];
	if (!knownAgents.has(name)) return null;
	const after = text.slice(match[0].length);
	if (after.length === 0) return { agent: name, rest: "" };
	const sep = after[0];
	if (sep !== " " && sep !== "\t" && sep !== "\n" && sep !== ":") return null;
	const body = after.slice(1).replace(/^[ \t\r\n]+/, "");
	if (body.trim() === "") return { agent: name, rest: "" };
	return { agent: name, rest: body };
}

/**
 * Synthesize a `TaskParams` payload equivalent to a `task` tool invocation
 * for the matched `@agent` directive. Kept separate from the parser so the
 * integration test can assert the dispatched shape without a live session.
 */
export function buildAtAgentTaskParams(match: AtAgentMatch): TaskParams {
	const item: TaskItem = {
		name: "AtAgent",
		task: match.rest,
	};
	return {
		agent: match.agent,
		tasks: [item],
	};
}

/**
 * Minimal structural shape of the `task` tool needed for `@agent` dispatch.
 * Defined here (rather than importing `TaskTool`) so the parser module has
 * no runtime dependency on the `task` tool implementation, and so the
 * integration test can supply a fake without instantiating `TaskTool`.
 */
export interface AtAgentDispatcher {
	execute(
		toolCallId: string,
		params: TaskParams,
	): Promise<{ content: ReadonlyArray<{ type: string; text?: string }> }>;
}

export type AtAgentDispatchOutcome =
	| { matched: false }
	| { matched: true; agent: string; rest: string; resultText: string };

/**
 * If `text` opens with a known `@<agent>` directive, dispatch via the given
 * `dispatcher` (the live `task` tool, in production) and return the buffered
 * result text. Otherwise return `{ matched: false }` so the caller can let
 * the prompt enter the normal agent loop.
 *
 * The dispatcher's permission set comes from the agent definition loaded
 * inside `TaskTool.execute()`, not from the parent.
 */
export async function dispatchAtAgentIfMatch(opts: {
	text: string;
	knownAgents: ReadonlySet<string>;
	toolCallId: string;
	dispatcher: AtAgentDispatcher;
}): Promise<AtAgentDispatchOutcome> {
	const match = parseAtAgent(opts.text, opts.knownAgents);
	if (!match) return { matched: false };
	const params = buildAtAgentTaskParams(match);
	const result = await opts.dispatcher.execute(opts.toolCallId, params);
	const resultText = result.content.find(part => part.type === "text")?.text ?? "";
	return { matched: true, agent: match.agent, rest: match.rest, resultText };
}
