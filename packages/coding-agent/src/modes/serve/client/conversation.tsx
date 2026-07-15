/**
 * Conversation pane: hydrated transcript + live event stream for one live
 * session. Renders user/assistant/custom messages, tool cards keyed by tool
 * call id, and system notices; `message_update` frames render the included
 * assistant snapshot (never manual delta application), coalesced to animation
 * frames.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ApprovalLayer } from "./approvals";
import type { LiveConnection, ServerFrame } from "./connection";
import { Markdown } from "./markdown";

interface ToolExecState {
	toolName: string;
	args?: unknown;
	intent?: string;
	partialResult?: unknown;
	result?: unknown;
	isError?: boolean;
	done: boolean;
}

interface NoticeItem {
	key: number;
	level: "info" | "warning" | "error";
	text: string;
}

interface ConversationModel {
	messages: AgentMessage[];
	streamingIndex: number | null;
	isStreaming: boolean;
	tools: Map<string, ToolExecState>;
	notices: NoticeItem[];
	sessionState: HeaderState | null;
	title: string | null;
}

const INITIAL_MODEL: ConversationModel = {
	messages: [],
	streamingIndex: null,
	isStreaming: false,
	tools: new Map(),
	notices: [],
	sessionState: null,
	title: null,
};

let noticeKey = 0;

interface HeaderState {
	modelLabel: string | null;
	sessionName: string | null;
	isStreaming: boolean;
}

/** Extract the few header fields the UI shows from an untyped get_state payload. */
function toHeaderState(data: object): HeaderState {
	let modelLabel: string | null = null;
	if ("model" in data && data.model && typeof data.model === "object") {
		const model = data.model;
		if ("provider" in model && typeof model.provider === "string" && "id" in model && typeof model.id === "string") {
			modelLabel = `${model.provider}/${model.id}`;
		}
	}
	return {
		modelLabel,
		sessionName: "sessionName" in data && typeof data.sessionName === "string" ? data.sessionName : null,
		isStreaming: "isStreaming" in data && data.isStreaming === true,
	};
}

type ModelAction =
	| { kind: "frame"; frame: ServerFrame }
	| { kind: "hydrate"; messages: AgentMessage[] }
	| { kind: "state"; state: HeaderState };

function isAgentMessage(value: unknown): value is AgentMessage {
	return Boolean(value) && typeof value === "object" && value !== null && "role" in value;
}

function pushNotice(model: ConversationModel, level: NoticeItem["level"], text: string): ConversationModel {
	noticeKey += 1;
	return { ...model, notices: [...model.notices, { key: noticeKey, level, text }] };
}

function applyFrame(model: ConversationModel, frame: ServerFrame): ConversationModel {
	switch (frame.type) {
		case "agent_start":
			return { ...model, isStreaming: true };
		case "agent_end":
			return { ...model, isStreaming: false, streamingIndex: null };
		case "message_start": {
			if (!isAgentMessage(frame.message)) return model;
			const message = frame.message;
			const messages = [...model.messages, message];
			return {
				...model,
				messages,
				streamingIndex: message.role === "assistant" ? messages.length - 1 : model.streamingIndex,
			};
		}
		case "message_update": {
			if (!isAgentMessage(frame.message)) return model;
			const messages = [...model.messages];
			if (model.streamingIndex !== null && model.streamingIndex < messages.length) {
				messages[model.streamingIndex] = frame.message;
				return { ...model, messages };
			}
			messages.push(frame.message);
			return { ...model, messages, streamingIndex: messages.length - 1 };
		}
		case "message_end": {
			if (!isAgentMessage(frame.message)) return model;
			const message = frame.message;
			const messages = [...model.messages];
			if (message.role === "assistant" && model.streamingIndex !== null && model.streamingIndex < messages.length) {
				messages[model.streamingIndex] = message;
				return { ...model, messages, streamingIndex: null };
			}
			// Non-assistant messages already landed via message_start; replace the
			// matching tail entry instead of duplicating it.
			const last = messages[messages.length - 1];
			if (
				last &&
				"timestamp" in last &&
				"timestamp" in message &&
				last.role === message.role &&
				last.timestamp === message.timestamp
			) {
				messages[messages.length - 1] = message;
				return { ...model, messages };
			}
			messages.push(message);
			return { ...model, messages };
		}
		case "tool_execution_start": {
			if (typeof frame.toolCallId !== "string" || typeof frame.toolName !== "string") return model;
			const tools = new Map(model.tools);
			tools.set(frame.toolCallId, {
				toolName: frame.toolName,
				args: frame.args,
				intent: typeof frame.intent === "string" ? frame.intent : undefined,
				done: false,
			});
			return { ...model, tools };
		}
		case "tool_execution_update": {
			if (typeof frame.toolCallId !== "string") return model;
			const existing = model.tools.get(frame.toolCallId);
			if (!existing) return model;
			const tools = new Map(model.tools);
			tools.set(frame.toolCallId, { ...existing, partialResult: frame.partialResult });
			return { ...model, tools };
		}
		case "tool_execution_end": {
			if (typeof frame.toolCallId !== "string") return model;
			const existing = model.tools.get(frame.toolCallId);
			const tools = new Map(model.tools);
			tools.set(frame.toolCallId, {
				toolName: existing?.toolName ?? (typeof frame.toolName === "string" ? frame.toolName : "tool"),
				args: existing?.args,
				intent: existing?.intent,
				result: frame.result,
				isError: frame.isError === true,
				done: true,
			});
			return { ...model, tools };
		}
		case "notice": {
			const level = frame.level === "warning" || frame.level === "error" ? frame.level : "info";
			return pushNotice(model, level, typeof frame.message === "string" ? frame.message : "");
		}
		case "auto_compaction_start":
			return pushNotice(model, "info", "Auto-compaction started…");
		case "auto_compaction_end":
			return frame.skipped === true ? model : pushNotice(model, "info", "Auto-compaction finished");
		case "auto_retry_start":
			return pushNotice(
				model,
				"warning",
				`Retrying (attempt ${String(frame.attempt)}/${String(frame.maxAttempts)}): ${typeof frame.errorMessage === "string" ? frame.errorMessage : ""}`,
			);
		case "auto_retry_end":
			return frame.success === true
				? model
				: pushNotice(
						model,
						"error",
						`Retry failed${typeof frame.finalError === "string" ? `: ${frame.finalError}` : ""}`,
					);
		case "retry_fallback_applied":
			return pushNotice(model, "warning", `Model fallback: ${String(frame.from)} → ${String(frame.to)}`);
		case "session_info_update":
			return { ...model, title: typeof frame.title === "string" ? frame.title : model.title };
		default:
			return model;
	}
}

function modelReducer(model: ConversationModel, action: ModelAction): ConversationModel {
	switch (action.kind) {
		case "frame":
			return applyFrame(model, action.frame);
		case "hydrate":
			return { ...model, messages: action.messages, streamingIndex: null, tools: new Map(model.tools) };
		case "state":
			return { ...model, sessionState: action.state, isStreaming: action.state.isStreaming };
	}
}

function contentText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function contentImages(content: string | (TextContent | ImageContent)[]): ImageContent[] {
	if (typeof content === "string") return [];
	return content.filter((block): block is ImageContent => block.type === "image");
}

function stringifyResult(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	// Tool results are frequently { content: [{type:"text", text}] } shaped.
	if (typeof value === "object" && "content" in value && Array.isArray(value.content)) {
		const parts: string[] = [];
		for (const block of value.content) {
			if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
				parts.push(block.text);
			}
		}
		if (parts.length > 0) return parts.join("\n");
	}
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

const DIFF_TOOLS = new Set(["edit", "apply_patch", "write"]);

function ResultBlock({ toolName, text }: { toolName: string; text: string }) {
	if (!text) return null;
	if (DIFF_TOOLS.has(toolName)) {
		return (
			<pre className="tool-output diff">
				{text.split("\n").map((line, i) => {
					const cls = line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-del" : undefined;
					return (
						<span key={i} className={cls}>
							{line}
							{"\n"}
						</span>
					);
				})}
			</pre>
		);
	}
	return <pre className="tool-output">{text}</pre>;
}

function ToolCard({
	callId,
	name,
	args,
	live,
	result,
}: {
	callId: string;
	name: string;
	args: Record<string, unknown> | undefined;
	live: ToolExecState | undefined;
	result: ToolResultMessage | undefined;
}) {
	const running = live !== undefined && !live.done && !result;
	const isError = result?.isError ?? live?.isError ?? false;
	const intent = live?.intent ?? (args && typeof args.i === "string" ? args.i : undefined);
	let bodyText: string;
	if (result) {
		bodyText = contentText(result.content);
	} else if (live?.done) {
		bodyText = stringifyResult(live.result);
	} else {
		bodyText = stringifyResult(live?.partialResult);
	}
	const argsJson = useMemo(() => (args ? JSON.stringify(args, null, 2) : ""), [args]);
	const command = args && typeof args.command === "string" ? args.command : undefined;

	return (
		<div className={isError ? "tool-card error" : running ? "tool-card running" : "tool-card"} data-call-id={callId}>
			<div className="tool-card-header">
				<span className="tool-name">{name}</span>
				{intent ? <span className="tool-intent">{intent}</span> : null}
				{running ? <span className="tool-spinner">●</span> : null}
				{isError ? <span className="tool-error-badge">error</span> : null}
			</div>
			{command ? <pre className="tool-command">$ {command}</pre> : null}
			{argsJson && !command ? (
				<details className="tool-args">
					<summary>args</summary>
					<pre>{argsJson}</pre>
				</details>
			) : null}
			<ResultBlock toolName={name} text={bodyText} />
			{result
				? contentImages(result.content).map((img, i) => (
						<img
							key={i}
							src={`data:${img.mimeType};base64,${img.data}`}
							alt="tool output"
							className="tool-image"
						/>
					))
				: null}
		</div>
	);
}

function MessageView({
	message,
	tools,
	resultsByCallId,
}: {
	message: AgentMessage;
	tools: Map<string, ToolExecState>;
	resultsByCallId: Map<string, ToolResultMessage>;
}) {
	if (message.role === "user") {
		if (message.synthetic || message.steering) return null;
		const text = contentText(message.content);
		const images = contentImages(message.content);
		if (!text && images.length === 0) return null;
		return (
			<div className="msg msg-user">
				{text ? <div className="msg-user-text">{text}</div> : null}
				{images.map((img, i) => (
					<img key={i} src={`data:${img.mimeType};base64,${img.data}`} alt="attachment" className="msg-image" />
				))}
			</div>
		);
	}

	if (message.role === "assistant") {
		return (
			<div className="msg msg-assistant">
				{message.content.map((block, i) => {
					const key = i;
					if (block.type === "thinking" && block.thinking.trim()) {
						return (
							<details key={key} className="thinking-block">
								<summary>thinking</summary>
								<Markdown text={block.thinking} />
							</details>
						);
					}
					if (block.type === "text" && block.text.trim()) {
						return <Markdown key={key} text={block.text} />;
					}
					if (block.type === "toolCall") {
						return (
							<ToolCard
								key={block.id}
								callId={block.id}
								name={block.name}
								args={block.arguments}
								live={tools.get(block.id)}
								result={resultsByCallId.get(block.id)}
							/>
						);
					}
					return null;
				})}
				{message.errorMessage ? <div className="msg-error">{message.errorMessage}</div> : null}
			</div>
		);
	}

	if (message.role === "custom") {
		if (message.display === false) return null;
		const text = contentText(message.content);
		if (!text) return null;
		return (
			<div className="msg msg-custom">
				<div className="msg-custom-label">{message.customType}</div>
				<Markdown text={text} />
			</div>
		);
	}

	// toolResult messages render inside their ToolCard; developer messages are internal.
	return null;
}

export function Conversation({ connection, visible }: { connection: LiveConnection; visible: boolean }) {
	const [model, dispatch] = useReducer(modelReducer, INITIAL_MODEL);
	const [status, setStatus] = useState(connection.status);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const pinnedToBottom = useRef(true);

	useEffect(() => {
		// Coalesce high-rate streaming frames to animation frames; everything
		// else dispatches immediately so ordering-sensitive frames stay exact.
		let pendingUpdate: ServerFrame | null = null;
		let raf = 0;
		const unsubscribeFrames = connection.subscribe(frame => {
			if (frame.type === "message_update") {
				pendingUpdate = frame;
				if (raf === 0) {
					raf = requestAnimationFrame(() => {
						raf = 0;
						if (pendingUpdate) {
							dispatch({ kind: "frame", frame: pendingUpdate });
							pendingUpdate = null;
						}
					});
				}
				return;
			}
			if (pendingUpdate) {
				dispatch({ kind: "frame", frame: pendingUpdate });
				pendingUpdate = null;
			}
			dispatch({ kind: "frame", frame });
			if (frame.type === "agent_end") {
				// True-up: local stream merging is best-effort; the persisted
				// transcript is authoritative once the turn settles.
				void hydrate();
			}
		});

		const hydrate = async () => {
			try {
				const stateResponse = await connection.request({ type: "get_state" });
				if (stateResponse.success && stateResponse.data && typeof stateResponse.data === "object") {
					dispatch({ kind: "state", state: toHeaderState(stateResponse.data) });
				}
				const messagesResponse = await connection.request({ type: "get_messages" });
				if (
					messagesResponse.success &&
					messagesResponse.data &&
					typeof messagesResponse.data === "object" &&
					"messages" in messagesResponse.data &&
					Array.isArray(messagesResponse.data.messages)
				) {
					dispatch({ kind: "hydrate", messages: messagesResponse.data.messages.filter(isAgentMessage) });
				}
			} catch {
				// Connection dropped mid-hydrate; the next open re-hydrates.
			}
		};

		const unsubscribeStatus = connection.subscribeStatus(next => {
			setStatus(next);
			if (next === "open") void hydrate();
		});
		if (connection.status === "open") void hydrate();

		return () => {
			unsubscribeFrames();
			unsubscribeStatus();
			if (raf !== 0) cancelAnimationFrame(raf);
		};
	}, [connection]);

	// Stick to the bottom while streaming unless the user scrolled up.
	useEffect(() => {
		const el = scrollRef.current;
		if (el && pinnedToBottom.current) {
			el.scrollTop = el.scrollHeight;
		}
	});

	const resultsByCallId = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const message of model.messages) {
			if (message.role === "toolResult") map.set(message.toolCallId, message);
		}
		return map;
	}, [model.messages]);

	const modelName = model.sessionState?.modelLabel ?? null;

	return (
		<div className="conversation" hidden={!visible}>
			<div className="conversation-header">
				<span className="conversation-title">{model.title ?? model.sessionState?.sessionName ?? "Session"}</span>
				{modelName ? <span className="conversation-model">{modelName}</span> : null}
				{model.isStreaming ? <span className="streaming-indicator">streaming…</span> : null}
				{status !== "open" ? <span className="connection-banner">reconnecting…</span> : null}
			</div>
			<div
				className="conversation-scroll"
				ref={scrollRef}
				onScroll={event => {
					const el = event.currentTarget;
					pinnedToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
				}}
			>
				{model.messages.map((message, i) => (
					<MessageView key={i} message={message} tools={model.tools} resultsByCallId={resultsByCallId} />
				))}
				{model.notices.map(notice => (
					<div key={notice.key} className={`notice notice-${notice.level}`}>
						{notice.text}
					</div>
				))}
			</div>
			<Composer connection={connection} isStreaming={model.isStreaming} disabled={status !== "open"} />
			<ApprovalLayer connection={connection} />
		</div>
	);
}

function Composer({
	connection,
	isStreaming,
	disabled,
}: {
	connection: LiveConnection;
	isStreaming: boolean;
	disabled: boolean;
}) {
	const [text, setText] = useState("");

	const submit = () => {
		const message = text.trim();
		if (!message) return;
		// While a turn is streaming, queued input steers it (TUI default).
		connection.send(isStreaming ? { type: "steer", message } : { type: "prompt", message });
		setText("");
	};

	return (
		<div className="composer">
			<textarea
				className="composer-input"
				value={text}
				disabled={disabled}
				placeholder={
					isStreaming ? "Steer the agent… (Enter to send)" : "Prompt… (Enter to send, Shift+Enter for newline)"
				}
				onChange={event => setText(event.target.value)}
				onKeyDown={event => {
					if (event.key === "Enter" && !event.shiftKey) {
						event.preventDefault();
						submit();
					}
				}}
				rows={3}
			/>
			<div className="composer-actions">
				{isStreaming ? (
					<button type="button" className="btn btn-danger" onClick={() => connection.send({ type: "abort" })}>
						Stop
					</button>
				) : null}
				<button type="button" className="btn btn-primary" onClick={submit} disabled={disabled || !text.trim()}>
					{isStreaming ? "Steer" : "Send"}
				</button>
			</div>
		</div>
	);
}
