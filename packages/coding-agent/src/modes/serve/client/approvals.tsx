/**
 * Modal queue for `extension_ui_request` frames: tool approvals, the ask
 * tool, extension dialogs, and OAuth URL hand-off all arrive through this one
 * surface. Replies are `extension_ui_response` frames keyed by request id.
 */
import { useEffect, useState } from "react";
import type { LiveConnection, ServerFrame } from "./connection";

interface SelectDialog {
	kind: "select";
	id: string;
	title: string;
	options: string[];
}

interface ConfirmDialog {
	kind: "confirm";
	id: string;
	title: string;
	message: string;
}

interface InputDialog {
	kind: "input";
	id: string;
	title: string;
	placeholder?: string;
}

interface EditorDialog {
	kind: "editor";
	id: string;
	title: string;
	prefill?: string;
}

type Dialog = SelectDialog | ConfirmDialog | InputDialog | EditorDialog;

interface Toast {
	key: number;
	level: "info" | "warning" | "error";
	text: string;
	url?: string;
}

let toastKey = 0;
const TOAST_TTL_MS = 8000;

function toDialog(frame: ServerFrame): Dialog | null {
	if (typeof frame.id !== "string" || typeof frame.method !== "string") return null;
	const id = frame.id;
	const title = typeof frame.title === "string" ? frame.title : "";
	switch (frame.method) {
		case "select": {
			const options = Array.isArray(frame.options)
				? frame.options.filter((option): option is string => typeof option === "string")
				: [];
			return options.length > 0 ? { kind: "select", id, title, options } : null;
		}
		case "confirm":
			return { kind: "confirm", id, title, message: typeof frame.message === "string" ? frame.message : "" };
		case "input":
			return {
				kind: "input",
				id,
				title,
				placeholder: typeof frame.placeholder === "string" ? frame.placeholder : undefined,
			};
		case "editor":
			return { kind: "editor", id, title, prefill: typeof frame.prefill === "string" ? frame.prefill : undefined };
		default:
			return null;
	}
}

export function ApprovalLayer({ connection }: { connection: LiveConnection }) {
	const [dialogs, setDialogs] = useState<Dialog[]>([]);
	const [toasts, setToasts] = useState<Toast[]>([]);
	const [draft, setDraft] = useState("");

	useEffect(() => {
		const pushToast = (level: Toast["level"], text: string, url?: string) => {
			toastKey += 1;
			const key = toastKey;
			setToasts(current => [...current, { key, level, text, url }]);
			window.setTimeout(() => {
				setToasts(current => current.filter(toast => toast.key !== key));
			}, TOAST_TTL_MS);
		};

		return connection.subscribe(frame => {
			if (frame.type !== "extension_ui_request") return;
			if (frame.method === "cancel" && typeof frame.targetId === "string") {
				setDialogs(current => current.filter(dialog => dialog.id !== frame.targetId));
				return;
			}
			if (frame.method === "notify") {
				const level = frame.notifyType === "warning" || frame.notifyType === "error" ? frame.notifyType : "info";
				pushToast(level, typeof frame.message === "string" ? frame.message : "");
				return;
			}
			if (frame.method === "open_url" && typeof frame.url === "string") {
				const url = typeof frame.launchUrl === "string" ? frame.launchUrl : frame.url;
				window.open(url, "_blank", "noopener");
				pushToast("info", typeof frame.instructions === "string" ? frame.instructions : "Opened login URL", url);
				return;
			}
			const dialog = toDialog(frame);
			if (dialog) {
				setDialogs(current => [...current, dialog]);
			}
		});
	}, [connection]);

	const active = dialogs[0];

	// Reset the text draft whenever a new dialog surfaces.
	useEffect(() => {
		if (active?.kind === "editor") setDraft(active.prefill ?? "");
		else setDraft("");
	}, [active]);

	const reply = (response: Record<string, unknown>) => {
		if (!active) return;
		connection.sendFrame({ type: "extension_ui_response", id: active.id, ...response });
		setDialogs(current => current.slice(1));
	};

	return (
		<>
			{toasts.length > 0 ? (
				<div className="toast-stack">
					{toasts.map(toast => (
						<div key={toast.key} className={`toast toast-${toast.level}`}>
							{toast.text}
							{toast.url ? (
								<a href={toast.url} target="_blank" rel="noopener noreferrer">
									{toast.url}
								</a>
							) : null}
						</div>
					))}
				</div>
			) : null}
			{active ? (
				<div className="dialog-backdrop">
					<div className="dialog">
						<div className="dialog-title">{active.title}</div>
						{active.kind === "select" ? (
							<div className="dialog-options">
								{active.options.map(option => (
									<button
										key={option}
										type="button"
										className="btn dialog-option"
										onClick={() => reply({ value: option })}
									>
										{option}
									</button>
								))}
							</div>
						) : null}
						{active.kind === "confirm" ? <div className="dialog-message">{active.message}</div> : null}
						{active.kind === "input" ? (
							<input
								className="dialog-input"
								value={draft}
								placeholder={active.placeholder}
								onChange={event => setDraft(event.target.value)}
								onKeyDown={event => {
									if (event.key === "Enter") reply({ value: draft });
								}}
							/>
						) : null}
						{active.kind === "editor" ? (
							<textarea
								className="dialog-editor"
								value={draft}
								rows={10}
								onChange={event => setDraft(event.target.value)}
							/>
						) : null}
						<div className="dialog-actions">
							{active.kind === "confirm" ? (
								<>
									<button type="button" className="btn btn-primary" onClick={() => reply({ confirmed: true })}>
										Confirm
									</button>
									<button type="button" className="btn" onClick={() => reply({ confirmed: false })}>
										Deny
									</button>
								</>
							) : null}
							{active.kind === "input" || active.kind === "editor" ? (
								<button type="button" className="btn btn-primary" onClick={() => reply({ value: draft })}>
									Submit
								</button>
							) : null}
							<button type="button" className="btn btn-ghost" onClick={() => reply({ cancelled: true })}>
								Cancel
							</button>
						</div>
					</div>
				</div>
			) : null}
		</>
	);
}
