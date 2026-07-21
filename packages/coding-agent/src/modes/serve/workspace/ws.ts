import { VERSION } from "@oh-my-pi/pi-utils";
import {
	type ErrorCode,
	parseWorkspaceFrame,
	TERMINAL_OPCODES,
	WORKSPACE_FEATURES,
	type WorkspaceFrame,
} from "@omp-desktop/protocol";
import type { ServerWebSocket } from "bun";
import type { WsData } from "../live-sessions";
import * as fsService from "./fs-service";
import * as gitService from "./git-service";
import * as lspService from "./lsp-service";
import { normalizeMetaRoot, WorkspaceMetaStore, workspaceMetaPath } from "./meta";
import { PathEscapeError, resolveInside } from "./paths";
import * as ptyService from "./pty-service";
import * as searchService from "./search-service";
import * as settingsService from "./settings-service";
import * as tasksService from "./tasks-service";
import { type WorkspaceWatcher, watchWorkspace } from "./watcher";

type WorkspaceRequest = Extract<WorkspaceFrame, { requestId: string }>;
type WorkspaceSocket = ServerWebSocket<WsData>;

const HELLO_FEATURES = [
	WORKSPACE_FEATURES.fs,
	WORKSPACE_FEATURES.git,
	WORKSPACE_FEATURES.search,
	WORKSPACE_FEATURES.gitGraph,
	WORKSPACE_FEATURES.meta,
	WORKSPACE_FEATURES.pty,
	WORKSPACE_FEATURES.tasks,
	WORKSPACE_FEATURES.lsp,
	WORKSPACE_FEATURES.settings,
];

const sockets = new Set<WorkspaceSocket>();
const subscriptions = new WeakMap<WorkspaceSocket, Map<string, WorkspaceWatcher>>();
let metaStore: WorkspaceMetaStore | null = null;
function getMetaStore(): WorkspaceMetaStore {
	const currentPath = workspaceMetaPath();
	if (!metaStore || metaStore.path !== currentPath) metaStore = new WorkspaceMetaStore(currentPath);
	return metaStore;
}

function defaultResultFields(requestType: string): Record<string, unknown> {
	switch (requestType) {
		case "workspace.hello.request":
			return { serverVersion: "", features: [] };
		case "workspace.fs.list.request":
			return { entries: [] };
		case "workspace.fs.read.request":
			return { content: "", mtime: 0, truncated: false };
		case "workspace.fs.write.request":
			return { mtime: 0 };
		case "workspace.fs.read_media.request":
			return { dataUrl: "", mime: "application/octet-stream", size: 0, tooLarge: false };
		case "workspace.fs.fuzzy.request":
			return { matches: [] };
		case "workspace.fs.watch.subscribe.request":
			return { subscriptionId: "" };
		case "workspace.fs.watch.unsubscribe.request":
			return {};
		case "workspace.git.status.request":
			return { isRepo: false, branch: null, entries: [] };
		case "workspace.git.diff.request":
			return { diff: "" };
		case "workspace.git.diff_stat.request":
		case "workspace.git.commit_files.request":
		case "workspace.git.compare.commits.request":
			return { files: [] };
		case "workspace.git.file_versions.request":
		case "workspace.git.commit_file_versions.request":
		case "workspace.git.compare.file_versions.request":
			return { original: "", modified: "" };
		case "workspace.git.log.request":
			return { commits: [] };
		case "workspace.git.refs.request":
			return { refs: [], head: null, headBranch: null };
		case "workspace.git.ahead_behind.request":
			return { aheadBehind: null };
		case "workspace.meta.list.request":
			return { entries: {} };
		case "workspace.meta.update.request":
			return { entry: { archived: false, pinned: false, lastReadAt: null } };
		case "workspace.pty.spawn.request":
			return { ptyId: "", slot: 0 };
		case "workspace.pty.resize.request":
		case "workspace.pty.kill.request":
			return {};
		case "workspace.tasks.list.request":
			return { tasks: [], errors: [] };
		case "workspace.lsp.sync.request":
			return { servers: [] };
		case "workspace.lsp.rpc.request":
			return { results: [] };
		case "workspace.lsp.diagnostics.request":
			return { diagnostics: [] };
		case "workspace.settings.get.request":
		case "workspace.settings.set.request":
			return { tabs: [], settings: [] };
		case "workspace.search.grep.request":
			return { matches: [], totalMatches: 0, filesWithMatches: 0, limitReached: false };
		default:
			return {};
	}
}

function responseTypeFor(requestType: string): string {
	return requestType.endsWith(".request") ? `${requestType.slice(0, -".request".length)}.response` : requestType;
}

function sendResponse(ws: WorkspaceSocket, frame: WorkspaceRequest, result: object): void {
	ws.send(
		JSON.stringify({
			type: responseTypeFor(frame.type),
			payload: { ...result, requestId: frame.requestId, error: null },
		}),
	);
}

function sendError(
	ws: WorkspaceSocket,
	requestType: string,
	requestId: string,
	message: string,
	errorCode: ErrorCode,
	extra: Record<string, unknown> = {},
): void {
	ws.send(
		JSON.stringify({
			type: responseTypeFor(requestType),
			payload: { ...defaultResultFields(requestType), ...extra, requestId, error: message, errorCode },
		}),
	);
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

function errorHasCode(error: unknown, expected: string): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) return false;
	return error.code === expected;
}

function isNotARepo(error: unknown): boolean {
	const message = errorMessage(error).toLowerCase();
	return (
		message.includes("not a git repository") ||
		message.includes("not a git repo") ||
		message.includes("not a repository")
	);
}

function isTooLarge(error: unknown): boolean {
	const message = errorMessage(error).toLowerCase();
	return message.includes("maxbuffer") || message.includes("too large");
}

function isConflictFailure(error: unknown): boolean {
	const message = errorMessage(error).toLowerCase();
	return (
		message.includes("conflict") ||
		message.includes("unmerged files") ||
		message.includes("would be overwritten") ||
		message.includes("fix conflicts") ||
		message.includes("could not apply")
	);
}

function assertRelativePathInside(root: string, relative: string | undefined): void {
	if (relative !== undefined) resolveInside(root, relative);
}

async function routeWorkspaceRequest(ws: WorkspaceSocket, frame: WorkspaceRequest): Promise<object | null> {
	switch (frame.type) {
		case "workspace.hello.request":
			return { serverVersion: VERSION, features: HELLO_FEATURES };
		case "workspace.fs.list.request":
			return { entries: await fsService.list(frame.root, frame.path, frame.showHidden) };
		case "workspace.fs.read.request":
			return await fsService.read(frame.root, frame.path);
		case "workspace.fs.write.request":
			return await fsService.write(frame.root, frame.path, frame.content, frame.ifMtime);
		case "workspace.fs.read_media.request":
			return await fsService.readMedia(frame.root, frame.path);
		case "workspace.fs.fuzzy.request":
			return { matches: await fsService.fuzzy(frame.root, frame.query, frame.limit) };
		case "workspace.fs.watch.subscribe.request": {
			const socketSubscriptions = subscriptions.get(ws);
			if (!socketSubscriptions) throw new Error("workspace socket is not open");
			const subscriptionId = crypto.randomUUID();
			const watcher = watchWorkspace(frame.root, event => {
				ws.send(JSON.stringify({ type: "workspace.fs.watch.event", subscriptionId, ...event }));
			});
			socketSubscriptions.set(subscriptionId, watcher);
			return { subscriptionId };
		}
		case "workspace.fs.watch.unsubscribe.request": {
			const watcher = subscriptions.get(ws)?.get(frame.subscriptionId);
			watcher?.close();
			subscriptions.get(ws)?.delete(frame.subscriptionId);
			return {};
		}
		case "workspace.git.status.request":
			return await gitService.status(frame.root);
		case "workspace.git.diff.request":
			assertRelativePathInside(frame.root, frame.path);
			return { diff: await gitService.diff(frame.root, frame.mode, frame.path) };
		case "workspace.git.diff_stat.request":
			return { files: await gitService.diffStat(frame.root, frame.mode) };
		case "workspace.git.file_versions.request":
			assertRelativePathInside(frame.root, frame.path);
			return await gitService.fileVersions(frame.root, frame.mode, frame.path);
		case "workspace.git.log.request":
			return { commits: await gitService.log(frame.root, frame.options) };
		case "workspace.git.refs.request":
			return await gitService.refs(frame.root);
		case "workspace.git.commit_files.request": {
			const [files, body] = await Promise.all([
				gitService.commitFiles(frame.root, frame.sha),
				gitService.commitBody(frame.root, frame.sha),
			]);
			return { files, body };
		}
		case "workspace.git.commit_file_versions.request":
			assertRelativePathInside(frame.root, frame.path);
			return await gitService.commitFileVersions(frame.root, frame.sha, frame.path);
		case "workspace.git.fetch.request":
			await gitService.fetch(frame.root);
			return {};
		case "workspace.git.ahead_behind.request":
			return { aheadBehind: await gitService.aheadBehind(frame.root) };
		case "workspace.git.checkout.commit.request":
			await gitService.checkoutCommit(frame.root, frame.sha);
			return {};
		case "workspace.git.checkout.branch.request":
			await gitService.checkoutBranch(frame.root, frame.name);
			return {};
		case "workspace.git.checkout.remote_branch.request":
			await gitService.checkoutRemoteBranch(frame.root, frame.remoteName, frame.branchName);
			return {};
		case "workspace.git.branch.create.request":
			await gitService.createBranch(frame.root, frame.name, frame.at, frame.checkout);
			return {};
		case "workspace.git.branch.rename.request":
			await gitService.renameBranch(frame.root, frame.oldName, frame.newName);
			return {};
		case "workspace.git.branch.delete.request":
			await gitService.deleteBranch(frame.root, frame.name, frame.force);
			return {};
		case "workspace.git.branch.delete_remote.request":
			await gitService.deleteRemoteBranch(frame.root, frame.remoteName, frame.branchName);
			return {};
		case "workspace.git.tag.create.request":
			await gitService.createTag(frame.root, frame.name, frame.at, frame.message);
			return {};
		case "workspace.git.tag.delete.request":
			await gitService.deleteTag(frame.root, frame.name);
			return {};
		case "workspace.git.merge.request":
			await gitService.merge(frame.root, frame.ref, frame.noFf);
			return {};
		case "workspace.git.cherry_pick.request":
			await gitService.cherryPick(frame.root, frame.sha, frame.mainline);
			return {};
		case "workspace.git.revert.request":
			await gitService.revertCommit(frame.root, frame.sha, frame.mainline);
			return {};
		case "workspace.git.reset.request":
			await gitService.resetTo(frame.root, frame.sha, frame.mode);
			return {};
		case "workspace.git.compare.commits.request":
			return { files: await gitService.compareCommits(frame.root, frame.from, frame.to) };
		case "workspace.git.compare.file_versions.request":
			assertRelativePathInside(frame.root, frame.path);
			return await gitService.compareFileVersions(frame.root, frame.from, frame.to, frame.path);
		case "workspace.git.commit.amend_message.request":
			await gitService.amendCommitMessage(frame.root, frame.message);
			return {};
		case "workspace.git.commit.drop.request":
			await gitService.dropCommit(frame.root, frame.sha);
			return {};
		case "workspace.git.rebase.onto.request":
			await gitService.rebaseOnto(frame.root, frame.sha);
			return {};
		case "workspace.git.pull.request":
			await gitService.pull(frame.root, frame.remoteName, frame.branchName);
			return {};
		case "workspace.git.stash.push.request":
			await gitService.stashPush(frame.root, frame.message, frame.includeUntracked);
			return {};
		case "workspace.git.reset_uncommitted.request":
			await gitService.resetUncommitted(frame.root, frame.mode);
			return {};
		case "workspace.git.clean_untracked.request":
			await gitService.cleanUntracked(frame.root, frame.directories);
			return {};
		case "workspace.meta.list.request":
			return { entries: await getMetaStore().list(frame.root) };
		case "workspace.meta.update.request": {
			const entry = await getMetaStore().update(frame.root, frame.sessionPath, frame.patch);
			broadcastWorkspaceEvent({
				type: "workspace.meta.changed.event",
				root: normalizeMetaRoot(frame.root),
				sessionPath: frame.sessionPath,
				entry,
			});
			return { entry };
		}
		case "workspace.pty.spawn.request": {
			const result = await ptyService.spawn(ws, frame.root, {
				cols: frame.cols,
				rows: frame.rows,
				command: frame.command,
				args: frame.args,
				cwd: frame.cwd,
				env: frame.env,
				shell: frame.shell,
			});
			sendResponse(ws, frame, result);
			ptyService.activate(ws, result.ptyId);
			return null;
		}
		case "workspace.pty.resize.request":
			ptyService.resize(ws, frame.ptyId, frame.cols, frame.rows);
			return {};
		case "workspace.pty.kill.request":
			ptyService.kill(ws, frame.ptyId);
			return {};
		case "workspace.tasks.list.request":
			return await tasksService.list(frame.root);
		case "workspace.lsp.sync.request":
			return await lspService.sync(frame.root, frame.path, frame.content);
		case "workspace.lsp.rpc.request":
			return await lspService.rpc(frame.root, frame.path, frame.method, frame.params);
		case "workspace.lsp.diagnostics.request":
			return await lspService.diagnostics(frame.root, frame.path);
		case "workspace.settings.get.request":
			return await settingsService.model();
		case "workspace.settings.set.request":
			return await settingsService.set(frame.path, frame.value);
		case "workspace.search.grep.request":
			return await searchService.search(frame.root, frame.query, frame.options);
		default:
			return null;
	}
}

function broadcastWorkspaceEvent(event: Record<string, unknown>): void {
	const serialized = JSON.stringify(event);
	for (const ws of sockets) ws.send(serialized);
}

async function sendMappedError(ws: WorkspaceSocket, frame: WorkspaceRequest, error: unknown): Promise<void> {
	if (error instanceof fsService.MtimeConflictError && frame.type === "workspace.fs.write.request") {
		let content = "";
		try {
			content = (await fsService.read(frame.root, frame.path)).content;
		} catch {
			// The mtime conflict is the actionable error; if the follow-up read fails,
			// still return the fresh mtime that write() captured.
		}
		sendError(ws, frame.type, frame.requestId, error.message, "mtime_conflict", {
			mtime: error.currentMtime,
			content,
		});
		return;
	}
	if (error instanceof PathEscapeError) {
		sendError(ws, frame.type, frame.requestId, error.message, "path_escape");
		return;
	}
	if (errorHasCode(error, "invalid_request")) {
		sendError(ws, frame.type, frame.requestId, errorMessage(error), "invalid_request");
		return;
	}
	if (errorHasCode(error, "ENOENT")) {
		sendError(ws, frame.type, frame.requestId, errorMessage(error), "not_found");
		return;
	}
	if (isTooLarge(error)) {
		sendError(ws, frame.type, frame.requestId, errorMessage(error), "too_large");
		return;
	}
	if (isNotARepo(error)) {
		sendError(ws, frame.type, frame.requestId, errorMessage(error), "not_a_repo");
		return;
	}
	if (isConflictFailure(error)) {
		sendError(ws, frame.type, frame.requestId, errorMessage(error), "conflict");
		return;
	}
	sendError(ws, frame.type, frame.requestId, errorMessage(error), "internal");
}

export function openWorkspaceSocket(ws: WorkspaceSocket): void {
	sockets.add(ws);
	subscriptions.set(ws, new Map());
	ptyService.openPtySocket(ws);
}

export function closeWorkspaceSocket(ws: WorkspaceSocket): void {
	ptyService.closePtySocket(ws);
	for (const watcher of subscriptions.get(ws)?.values() ?? []) watcher.close();
	subscriptions.delete(ws);
	sockets.delete(ws);
}

export function handleWorkspaceMessage(ws: WorkspaceSocket, raw: string | Buffer): void {
	if (typeof raw !== "string") {
		if (raw.length >= 2 && raw[0] === TERMINAL_OPCODES.Input) {
			ptyService.writeInput(ws, raw[1] as number, raw.subarray(2));
		}
		return;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return;
	}
	const frame = parseWorkspaceFrame(parsed);
	if (!frame) {
		if (parsed && typeof parsed === "object" && "type" in parsed && "requestId" in parsed) {
			const type = parsed.type;
			const requestId = parsed.requestId;
			if (
				typeof type === "string" &&
				type.startsWith("workspace.") &&
				type.endsWith(".request") &&
				typeof requestId === "string"
			) {
				sendError(ws, type, requestId, "invalid request", "invalid_request");
			}
		}
		return;
	}
	if (!("requestId" in frame)) return;
	void routeWorkspaceRequest(ws, frame).then(
		result => {
			if (result) sendResponse(ws, frame, result);
		},
		error => {
			void sendMappedError(ws, frame, error);
		},
	);
}
