/**
 * Top-level layout: project rail → session list → conversations.
 *
 * Open conversations stay mounted (hidden when inactive) so flipping between
 * projects/sessions never tears down a streaming WebSocket.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WireProjectInfo, WireSessionInfo } from "../http";
import { ApiAuthError, api, setToken } from "./api";
import { LiveConnection } from "./connection";
import { Conversation } from "./conversation";

interface LiveSessionInfo {
	id: string;
	cwd: string;
	sessionPath: string;
}

interface OpenConversation {
	liveId: string;
	cwd: string;
	connection: LiveConnection;
}

function shortenCwd(cwd: string): string {
	const parts = cwd.split("/").filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1] : cwd;
}

function formatAge(epochMs: number): string {
	const deltaSec = Math.max(0, (Date.now() - epochMs) / 1000);
	if (deltaSec < 60) return "now";
	if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m`;
	if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h`;
	return `${Math.floor(deltaSec / 86400)}d`;
}

function TokenPrompt({ onSubmit }: { onSubmit: (token: string) => void }) {
	const [value, setValue] = useState("");
	return (
		<div className="token-prompt">
			<div className="token-prompt-card">
				<h1>Oh My Pi</h1>
				<p>This server requires an access token. It was printed by `omp serve` at startup.</p>
				<input
					className="dialog-input"
					value={value}
					placeholder="token"
					onChange={event => setValue(event.target.value)}
					onKeyDown={event => {
						if (event.key === "Enter" && value.trim()) onSubmit(value.trim());
					}}
				/>
				<button
					type="button"
					className="btn btn-primary"
					disabled={!value.trim()}
					onClick={() => onSubmit(value.trim())}
				>
					Connect
				</button>
			</div>
		</div>
	);
}

export default function App() {
	const [authFailed, setAuthFailed] = useState(false);
	const [projects, setProjects] = useState<WireProjectInfo[]>([]);
	const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
	const [sessions, setSessions] = useState<WireSessionInfo[]>([]);
	const [live, setLive] = useState<LiveSessionInfo[]>([]);
	const [open, setOpen] = useState<OpenConversation[]>([]);
	const [activeLiveId, setActiveLiveId] = useState<string | null>(null);
	const [projectDraft, setProjectDraft] = useState("");
	const [lastError, setLastError] = useState<string | null>(null);
	const connections = useRef(new Map<string, LiveConnection>());

	const report = useCallback((err: unknown) => {
		if (err instanceof ApiAuthError) {
			setAuthFailed(true);
			return;
		}
		setLastError(err instanceof Error ? err.message : String(err));
	}, []);

	const refreshProjects = useCallback(async () => {
		try {
			const [projectsResponse, liveResponse] = await Promise.all([
				api<{ projects: WireProjectInfo[] }>("/api/projects"),
				api<{ sessions: LiveSessionInfo[] }>("/api/live"),
			]);
			setProjects(projectsResponse.projects);
			setLive(liveResponse.sessions);
		} catch (err) {
			report(err);
		}
	}, [report]);

	const refreshSessions = useCallback(
		async (cwd: string) => {
			try {
				const [sessionsResponse, liveResponse] = await Promise.all([
					api<{ sessions: WireSessionInfo[] }>(`/api/sessions?cwd=${encodeURIComponent(cwd)}`),
					api<{ sessions: LiveSessionInfo[] }>("/api/live"),
				]);
				setSessions(sessionsResponse.sessions);
				setLive(liveResponse.sessions);
			} catch (err) {
				report(err);
			}
		},
		[report],
	);

	useEffect(() => {
		void refreshProjects();
	}, [refreshProjects]);

	useEffect(() => {
		if (selectedCwd) void refreshSessions(selectedCwd);
		else setSessions([]);
	}, [selectedCwd, refreshSessions]);

	const attach = useCallback((info: LiveSessionInfo) => {
		let connection = connections.current.get(info.id);
		if (!connection) {
			connection = new LiveConnection(info.id);
			connections.current.set(info.id, connection);
			setOpen(current => [...current, { liveId: info.id, cwd: info.cwd, connection: connection as LiveConnection }]);
		}
		setActiveLiveId(info.id);
	}, []);

	const openSession = useCallback(
		async (cwd: string, sessionPath?: string) => {
			setLastError(null);
			// Re-attach when the transcript is already live server-side.
			const existing = sessionPath ? live.find(entry => entry.sessionPath === sessionPath) : undefined;
			if (existing) {
				attach(existing);
				return;
			}
			try {
				const created = await api<LiveSessionInfo>("/api/live", {
					method: "POST",
					body: JSON.stringify(sessionPath ? { cwd, sessionPath } : { cwd }),
				});
				attach(created);
				await refreshSessions(cwd);
			} catch (err) {
				report(err);
			}
		},
		[attach, live, refreshSessions, report],
	);

	const closeConversation = useCallback(
		async (liveId: string) => {
			connections.current.get(liveId)?.dispose();
			connections.current.delete(liveId);
			setOpen(current => current.filter(entry => entry.liveId !== liveId));
			setActiveLiveId(current => (current === liveId ? null : current));
			try {
				await api(`/api/live/${encodeURIComponent(liveId)}`, { method: "DELETE" });
			} catch (err) {
				report(err);
			}
			await refreshProjects();
			if (selectedCwd) await refreshSessions(selectedCwd);
		},
		[refreshProjects, refreshSessions, selectedCwd, report],
	);

	const addProject = useCallback(async () => {
		const cwd = projectDraft.trim();
		if (!cwd) return;
		setLastError(null);
		try {
			const added = await api<{ cwd: string }>("/api/projects", { method: "POST", body: JSON.stringify({ cwd }) });
			setProjectDraft("");
			setProjects(current =>
				current.some(project => project.cwd === added.cwd)
					? current
					: [{ cwd: added.cwd, sessionCount: 0, lastModified: Date.now() }, ...current],
			);
			setSelectedCwd(added.cwd);
		} catch (err) {
			report(err);
		}
	}, [projectDraft, report]);

	const livePathSet = useMemo(() => new Set(live.map(entry => entry.sessionPath)), [live]);
	const openIdSet = useMemo(() => new Set(open.map(entry => entry.liveId)), [open]);

	if (authFailed) {
		return (
			<TokenPrompt
				onSubmit={token => {
					setToken(token);
					setAuthFailed(false);
					void refreshProjects();
				}}
			/>
		);
	}

	return (
		<div className="app">
			<aside className="project-rail">
				<div className="rail-header">Oh My Pi</div>
				<div className="rail-add">
					<input
						className="rail-add-input"
						value={projectDraft}
						placeholder="/absolute/project/path"
						onChange={event => setProjectDraft(event.target.value)}
						onKeyDown={event => {
							if (event.key === "Enter") void addProject();
						}}
					/>
					<button type="button" className="btn" onClick={() => void addProject()}>
						Add
					</button>
				</div>
				<div className="rail-projects">
					{projects.map(project => (
						<button
							key={project.cwd}
							type="button"
							className={project.cwd === selectedCwd ? "rail-project active" : "rail-project"}
							title={project.cwd}
							onClick={() => setSelectedCwd(project.cwd)}
						>
							<span className="rail-project-name">{shortenCwd(project.cwd)}</span>
							<span className="rail-project-meta">
								{project.sessionCount} · {formatAge(project.lastModified)}
							</span>
						</button>
					))}
				</div>
			</aside>

			<aside className="session-pane">
				{selectedCwd ? (
					<>
						<div className="session-pane-header">
							<span className="session-pane-cwd" title={selectedCwd}>
								{shortenCwd(selectedCwd)}
							</span>
							<button type="button" className="btn btn-primary" onClick={() => void openSession(selectedCwd)}>
								New session
							</button>
						</div>
						<div className="session-list">
							{open
								.filter(entry => entry.cwd === selectedCwd)
								.map(entry => (
									<div
										key={entry.liveId}
										className={entry.liveId === activeLiveId ? "session-row live active" : "session-row live"}
									>
										<button
											type="button"
											className="session-row-main"
											onClick={() => setActiveLiveId(entry.liveId)}
										>
											<span className="live-dot" />
											<span className="session-row-title">live session</span>
										</button>
										<button
											type="button"
											className="btn btn-ghost session-row-close"
											title="Close live session"
											onClick={() => void closeConversation(entry.liveId)}
										>
											×
										</button>
									</div>
								))}
							{sessions.map(session => {
								const isLive = livePathSet.has(session.path);
								const liveEntry = live.find(entry => entry.sessionPath === session.path);
								const alreadyOpen = liveEntry !== undefined && openIdSet.has(liveEntry.id);
								if (alreadyOpen) return null;
								return (
									<div key={session.path} className="session-row">
										<button
											type="button"
											className="session-row-main"
											onClick={() => void openSession(session.cwd, session.path)}
										>
											{isLive ? <span className="live-dot" /> : null}
											<span className="session-row-title">
												{session.title ??
													(session.firstMessage ? session.firstMessage.slice(0, 80) : session.id)}
											</span>
											<span className="session-row-meta">
												{session.messageCount} msgs · {formatAge(session.modified)}
											</span>
										</button>
									</div>
								);
							})}
							{sessions.length === 0 ? <div className="session-empty">No sessions yet.</div> : null}
						</div>
					</>
				) : (
					<div className="session-empty">Select a project.</div>
				)}
			</aside>

			<main className="conversation-pane">
				{lastError ? <div className="notice notice-error app-error">{lastError}</div> : null}
				{open.map(entry => (
					<Conversation key={entry.liveId} connection={entry.connection} visible={entry.liveId === activeLiveId} />
				))}
				{open.length === 0 || activeLiveId === null ? (
					<div className="conversation-placeholder">Open or create a session to start.</div>
				) : null}
			</main>
		</div>
	);
}
