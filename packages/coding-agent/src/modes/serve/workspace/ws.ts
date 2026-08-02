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
import * as commandsService from "./commands-service";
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
	WORKSPACE_FEATURES.fsMutate,
	WORKSPACE_FEATURES.git,
	WORKSPACE_FEATURES.search,
	WORKSPACE_FEATURES.gitGraph,
	WORKSPACE_FEATURES.gitStaging,
	WORKSPACE_FEATURES.gitApplyPatch,
	WORKSPACE_FEATURES.gitFileLog,
	WORKSPACE_FEATURES.gitBlame,
	WORKSPACE_FEATURES.meta,
	WORKSPACE_FEATURES.pty,
	WORKSPACE_FEATURES.ptyAttach,
	WORKSPACE_FEATURES.tasks,
	WORKSPACE_FEATURES.commands,
	WORKSPACE_FEATURES.lsp,
	WORKSPACE_FEATURES.settings,
	WORKSPACE_FEATURES.gitConfig,
];

const sockets = new Set<WorkspaceSocket>();
const subscriptions = new WeakMap<WorkspaceSocket, Map<string, WorkspaceWatcher>>();
let metaStore: WorkspaceMetaStore | null = null;
function getMetaStore(): WorkspaceMetaStore {
	const currentPath = workspaceMetaPath();
	if (!metaStore || metaStore.path !== currentPath) metaStore = new WorkspaceMetaStore(currentPath);
	return metaStore;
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
			payload: { ...extra, requestId, error: message, errorCode },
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

type WorkspaceRequestType = WorkspaceRequest["type"];

type RequestHandler<K extends WorkspaceRequestType> = (
	ws: WorkspaceSocket,
	frame: Extract<WorkspaceRequest, { type: K }>,
) => Promise<object | null> | object | null;

/**
 * One handler per request type. The mapped type makes this exhaustive: a new
 * frame with no handler is a compile error, not a silent no-response hang, and
 * each handler sees its frame narrowed to the matching variant. A handler
 * returns the result object to send, or `null` when it already responded itself
 * (pty.spawn must reply before it activates the output stream).
 */
const requestHandlers: { [K in WorkspaceRequestType]: RequestHandler<K> } = {
	"workspace.hello.request": () => ({ serverVersion: VERSION, features: HELLO_FEATURES }),
	"workspace.fs.list.request": async (_ws, f) => ({
		entries: await fsService.list(f.root, f.path, f.showHidden, f.showIgnored),
	}),
	"workspace.fs.read.request": (_ws, f) => fsService.read(f.root, f.path),
	"workspace.fs.write.request": (_ws, f) => fsService.write(f.root, f.path, f.content, f.ifMtime),
	"workspace.fs.read_media.request": (_ws, f) => fsService.readMedia(f.root, f.path),
	"workspace.fs.fuzzy.request": async (_ws, f) => ({ matches: await fsService.fuzzy(f.root, f.query, f.limit) }),
	"workspace.fs.create.request": async (_ws, f) => {
		await fsService.create(f.root, f.path, f.kind);
		return {};
	},
	"workspace.fs.rename.request": async (_ws, f) => {
		await fsService.rename(f.root, f.from, f.to);
		return {};
	},
	"workspace.fs.copy.request": async (_ws, f) => {
		await fsService.copy(f.root, f.from, f.to);
		return {};
	},
	"workspace.fs.delete.request": async (_ws, f) => {
		await fsService.remove(f.root, f.path);
		return {};
	},
	"workspace.fs.watch.subscribe.request": (ws, f) => {
		const socketSubscriptions = subscriptions.get(ws);
		if (!socketSubscriptions) throw new Error("workspace socket is not open");
		const subscriptionId = crypto.randomUUID();
		const watcher = watchWorkspace(f.root, event => {
			ws.send(JSON.stringify({ type: "workspace.fs.watch.event", subscriptionId, ...event }));
		});
		socketSubscriptions.set(subscriptionId, watcher);
		return { subscriptionId };
	},
	"workspace.fs.watch.unsubscribe.request": (ws, f) => {
		const watcher = subscriptions.get(ws)?.get(f.subscriptionId);
		watcher?.close();
		subscriptions.get(ws)?.delete(f.subscriptionId);
		return {};
	},
	"workspace.git.status.request": (_ws, f) => gitService.status(f.root),
	"workspace.git.stage.request": async (_ws, f) => {
		for (const relPath of f.paths) assertRelativePathInside(f.root, relPath);
		await gitService.stage(f.root, f.paths);
		return {};
	},
	"workspace.git.unstage.request": async (_ws, f) => {
		for (const relPath of f.paths) assertRelativePathInside(f.root, relPath);
		await gitService.unstage(f.root, f.paths);
		return {};
	},
	"workspace.git.apply_patch.request": async (_ws, f) => {
		await gitService.applyPatch(f.root, f.patch, { reverse: f.reverse });
		return {};
	},
	"workspace.git.commit.request": (_ws, f) => gitService.commit(f.root, f.message, { all: f.all, amend: f.amend }),
	"workspace.git.diff.request": async (_ws, f) => {
		assertRelativePathInside(f.root, f.path);
		return { diff: await gitService.diff(f.root, f.mode, f.path) };
	},
	"workspace.git.diff_stat.request": async (_ws, f) => ({ files: await gitService.diffStat(f.root, f.mode) }),
	"workspace.git.file_versions.request": (_ws, f) => {
		assertRelativePathInside(f.root, f.path);
		return gitService.fileVersions(f.root, f.mode, f.path);
	},
	"workspace.git.blame.request": async (_ws, f) => {
		assertRelativePathInside(f.root, f.path);
		const [hunks, viewer] = await Promise.all([gitService.blame(f.root, f.path, f.sha), gitService.identity(f.root)]);
		return { hunks, viewer: viewer ?? undefined };
	},
	"workspace.git.log.request": async (_ws, f) => ({ commits: await gitService.log(f.root, f.options) }),
	"workspace.git.file_log.request": async (_ws, f) => {
		assertRelativePathInside(f.root, f.path);
		return {
			commits: await gitService.fileLog(f.root, f.path, {
				maxCount: f.maxCount,
				skip: f.skip,
				follow: f.follow,
			}),
		};
	},
	"workspace.git.refs.request": (_ws, f) => gitService.refs(f.root),
	"workspace.git.commit_files.request": async (_ws, f) => {
		const [files, body] = await Promise.all([
			gitService.commitFiles(f.root, f.sha),
			gitService.commitBody(f.root, f.sha),
		]);
		return { files, body };
	},
	"workspace.git.commit_file_versions.request": (_ws, f) => {
		assertRelativePathInside(f.root, f.path);
		return gitService.commitFileVersions(f.root, f.sha, f.path);
	},
	"workspace.git.fetch.request": async (_ws, f) => {
		await gitService.fetch(f.root);
		return {};
	},
	"workspace.git.ahead_behind.request": async (_ws, f) => ({ aheadBehind: await gitService.aheadBehind(f.root) }),
	"workspace.git.checkout.commit.request": async (_ws, f) => {
		await gitService.checkoutCommit(f.root, f.sha);
		return {};
	},
	"workspace.git.checkout.branch.request": async (_ws, f) => {
		await gitService.checkoutBranch(f.root, f.name);
		return {};
	},
	"workspace.git.checkout.remote_branch.request": async (_ws, f) => {
		await gitService.checkoutRemoteBranch(f.root, f.remoteName, f.branchName);
		return {};
	},
	"workspace.git.branch.create.request": async (_ws, f) => {
		await gitService.createBranch(f.root, f.name, f.at, f.checkout);
		return {};
	},
	"workspace.git.branch.rename.request": async (_ws, f) => {
		await gitService.renameBranch(f.root, f.oldName, f.newName);
		return {};
	},
	"workspace.git.branch.delete.request": async (_ws, f) => {
		await gitService.deleteBranch(f.root, f.name, f.force);
		return {};
	},
	"workspace.git.branch.delete_remote.request": async (_ws, f) => {
		await gitService.deleteRemoteBranch(f.root, f.remoteName, f.branchName);
		return {};
	},
	"workspace.git.tag.create.request": async (_ws, f) => {
		await gitService.createTag(f.root, f.name, f.at, f.message);
		return {};
	},
	"workspace.git.tag.delete.request": async (_ws, f) => {
		await gitService.deleteTag(f.root, f.name);
		return {};
	},
	"workspace.git.merge.request": async (_ws, f) => {
		await gitService.merge(f.root, f.ref, f.noFf);
		return {};
	},
	"workspace.git.cherry_pick.request": async (_ws, f) => {
		await gitService.cherryPick(f.root, f.sha, f.mainline);
		return {};
	},
	"workspace.git.revert.request": async (_ws, f) => {
		await gitService.revertCommit(f.root, f.sha, f.mainline);
		return {};
	},
	"workspace.git.reset.request": async (_ws, f) => {
		await gitService.resetTo(f.root, f.sha, f.mode);
		return {};
	},
	"workspace.git.compare.commits.request": async (_ws, f) => ({
		files: await gitService.compareCommits(f.root, f.from, f.to),
	}),
	"workspace.git.compare.file_versions.request": (_ws, f) => {
		assertRelativePathInside(f.root, f.path);
		return gitService.compareFileVersions(f.root, f.from, f.to, f.path);
	},
	"workspace.git.commit.amend_message.request": async (_ws, f) => {
		await gitService.amendCommitMessage(f.root, f.message);
		return {};
	},
	"workspace.git.commit.drop.request": async (_ws, f) => {
		await gitService.dropCommit(f.root, f.sha);
		return {};
	},
	"workspace.git.rebase.onto.request": async (_ws, f) => {
		await gitService.rebaseOnto(f.root, f.sha);
		return {};
	},
	"workspace.git.pull.request": async (_ws, f) => {
		await gitService.pull(f.root, f.remoteName, f.branchName);
		return {};
	},
	"workspace.git.stash.push.request": async (_ws, f) => {
		await gitService.stashPush(f.root, f.message, f.includeUntracked);
		return {};
	},
	"workspace.git.reset_uncommitted.request": async (_ws, f) => {
		await gitService.resetUncommitted(f.root, f.mode);
		return {};
	},
	"workspace.git.clean_untracked.request": async (_ws, f) => {
		await gitService.cleanUntracked(f.root, f.directories);
		return {};
	},
	"workspace.git.repos.request": async (_ws, f) => ({ repos: await gitService.listRepos(f.root) }),
	"workspace.git.stash.list.request": async (_ws, f) => ({ stashes: await gitService.stashList(f.root) }),
	"workspace.git.stash.apply.request": async (_ws, f) => {
		await gitService.stashApply(f.root, f.index);
		return {};
	},
	"workspace.git.stash.pop.request": async (_ws, f) => {
		await gitService.stashPop(f.root, f.index);
		return {};
	},
	"workspace.git.stash.drop.request": async (_ws, f) => {
		await gitService.stashDrop(f.root, f.index);
		return {};
	},
	"workspace.git.push.request": async (_ws, f) => {
		await gitService.push(f.root, f.remote, f.branch, f.setUpstream, f.force);
		return {};
	},
	"workspace.git.squash.request": async (_ws, f) => {
		await gitService.squashCommits(f.root, f.commits, f.message);
		return {};
	},
	"workspace.git.drop_commits.request": async (_ws, f) => {
		await gitService.dropCommits(f.root, f.commits);
		return {};
	},
	"workspace.git.archive.request": async (_ws, f) => {
		await gitService.archiveCommit(f.root, f.treeish, f.output, f.format);
		return {};
	},
	"workspace.git.config.get.request": (_ws, f) => gitService.configUser(f.root),
	"workspace.git.config.set_user.request": async (_ws, f) => {
		await gitService.configSetUser(f.root, { name: f.name, email: f.email });
		return {};
	},
	"workspace.git.remote.list.request": async (_ws, f) => ({ remotes: await gitService.remoteList(f.root) }),
	"workspace.git.remote.add.request": async (_ws, f) => {
		await gitService.remoteAdd(f.root, f.name, f.url);
		return {};
	},
	"workspace.git.remote.remove.request": async (_ws, f) => {
		await gitService.remoteRemove(f.root, f.name);
		return {};
	},
	"workspace.git.remote.set_url.request": async (_ws, f) => {
		await gitService.remoteSetUrl(f.root, f.name, f.url, f.push);
		return {};
	},
	"workspace.git.remote.prune.request": async (_ws, f) => {
		await gitService.remotePrune(f.root, f.name);
		return {};
	},
	"workspace.meta.list.request": async (_ws, f) => ({ entries: await getMetaStore().list(f.root) }),
	"workspace.meta.update.request": async (_ws, f) => {
		const entry = await getMetaStore().update(f.root, f.sessionPath, f.patch);
		broadcastWorkspaceEvent({
			type: "workspace.meta.changed.event",
			root: normalizeMetaRoot(f.root),
			sessionPath: f.sessionPath,
			entry,
		});
		return { entry };
	},
	"workspace.pty.spawn.request": async (ws, f) => {
		const result = await ptyService.spawn(ws, f.root, {
			cols: f.cols,
			rows: f.rows,
			command: f.command,
			args: f.args,
			cwd: f.cwd,
			env: f.env,
			shell: f.shell,
		});
		// Reply before activating so the client has the slot before output flows.
		sendResponse(ws, f, result);
		ptyService.activate(ws, result.ptyId);
		return null;
	},
	"workspace.pty.resize.request": (ws, f) => {
		ptyService.resize(ws, f.ptyId, f.cols, f.rows);
		return {};
	},
	"workspace.pty.kill.request": (ws, f) => {
		ptyService.kill(ws, f.ptyId);
		return {};
	},
	"workspace.pty.list.request": (_ws, f) => ({ sessions: ptyService.list(f.root) }),
	"workspace.pty.attach.request": (ws, f) => {
		const result = ptyService.attach(ws, f.ptyId, { cols: f.cols, rows: f.rows, since: f.since });
		// Reply before activating so the client has the slot before replay flows.
		sendResponse(ws, f, result);
		ptyService.activate(ws, f.ptyId);
		return null;
	},
	"workspace.tasks.list.request": (_ws, f) => tasksService.list(f.root),
	"workspace.commands.list.request": async (_ws, f) => ({ commands: await commandsService.list(f.root) }),
	"workspace.lsp.sync.request": (_ws, f) => lspService.sync(f.root, f.path, f.content),
	"workspace.lsp.rpc.request": (_ws, f) => lspService.rpc(f.root, f.path, f.method, f.params),
	"workspace.lsp.diagnostics.request": (_ws, f) => lspService.diagnostics(f.root, f.path),
	"workspace.lsp.servers.request": (_ws, f) => lspService.servers(f.root),
	"workspace.settings.get.request": () => settingsService.model(),
	"workspace.settings.set.request": (_ws, f) => settingsService.set(f.path, f.value),
	"workspace.search.grep.request": (_ws, f) => searchService.search(f.root, f.query, f.options),
};

async function routeWorkspaceRequest(ws: WorkspaceSocket, frame: WorkspaceRequest): Promise<object | null> {
	const handler = requestHandlers[frame.type] as (
		ws: WorkspaceSocket,
		frame: WorkspaceRequest,
	) => Promise<object | null> | object | null;
	return handler(ws, frame);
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
