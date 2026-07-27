/**
 * Filesystem watch host capability.
 *
 * Backed by `@parcel/watcher` (the native watcher VS Code and opencode ship):
 * one async `subscribe` per workspace root, with an `ignore` list so the watch
 * never descends into `node_modules`/`.git`/build outputs. `node:fs.watch({
 * recursive: true })` was the v1 backend, but on Linux it registers an inotify
 * watch per directory *synchronously on the main thread* — walking the whole
 * tree including `node_modules` (21k+ dirs on this monorepo). That blocked the
 * Electron main event loop for up to ~1.8s on every project flip, stalling the
 * file tree, git status, and the sidecar proxy alongside it. Parcel's subscribe
 * returns in ~1ms and does its walk off-thread, honoring the ignore globs.
 *
 * Every detected change also invalidates the shared native scan cache
 * ({@link invalidateFsScanCache}) so the fuzzy index stays coherent with
 * external edits (the agent writes files constantly).
 */
import * as path from "node:path";
import { invalidateFsScanCache } from "@oh-my-pi/pi-natives";
import ParcelWatcher from "@parcel/watcher";

type FsWatchEventKind = "create" | "update" | "delete";

/** A single change under a watched workspace root. */
export interface FsWatchEvent {
	/** Workspace root this event belongs to. */
	root: string;
	/** Forward-slashed path relative to `root`. */
	path: string;
	kind: FsWatchEventKind;
}

/** A live watch subscription; call {@link close} to stop it. */
export interface WorkspaceWatcher {
	close(): void;
}

/**
 * Directories and files never worth watching. Mirrors the gitignore-aware
 * exclusions the native tree/index scans apply by default, so watch events line
 * up with what the explorer and fuzzy index normally show. Glob form
 * (`**​/x/**`) is required: a bare `node_modules` only matches the root copy,
 * not the per-package `node_modules` a monorepo is full of.
 *
 * Watching and listing are deliberately separate axes: a client that asks for
 * `showIgnored` can expand `node_modules` in the tree, but it is still never
 * watched — the whole point of the list is that registering inotify watches
 * across a vendor tree is what stalled the main thread. Such a directory shows
 * a snapshot that goes stale until the next explicit refresh.
 */
const IGNORE_DIRS = [
	"node_modules",
	".git",
	".svn",
	".hg",
	"bower_components",
	".pnpm-store",
	"vendor",
	".npm",
	"dist",
	"build",
	"out",
	".next",
	"target",
	"bin",
	"obj",
	".turbo",
	".output",
	".cache",
	"__pycache__",
	".pytest_cache",
	"mypy_cache",
	".history",
	".gradle",
	".idea",
	".vscode",
];

const IGNORE: string[] = [
	...IGNORE_DIRS.map(dir => `**/${dir}/**`),
	"**/*.log",
	"**/*.swp",
	"**/*.swo",
	"**/*.pyc",
	"**/.DS_Store",
	"**/Thumbs.db",
];

/** Native backend for the current platform; `undefined` lets parcel pick. */
function backendFor(platform: NodeJS.Platform): ParcelWatcher.BackendType | undefined {
	if (platform === "win32") return "windows";
	if (platform === "darwin") return "fs-events";
	if (platform === "linux") return "inotify";
	return undefined;
}

/**
 * Watch `root` recursively (minus {@link IGNORE}), reporting each change as
 * create/update/delete. The subscription is set up asynchronously; the returned
 * handle is valid immediately and {@link WorkspaceWatcher.close} tears down the
 * subscription whenever it becomes ready.
 */
export function watchWorkspace(root: string, onEvent: (event: FsWatchEvent) => void): WorkspaceWatcher {
	const normalizedRoot = path.resolve(root);
	let subscription: ParcelWatcher.AsyncSubscription | undefined;
	let closed = false;

	const callback: ParcelWatcher.SubscribeCallback = (_error, events) => {
		if (closed) return;
		for (const event of events) {
			invalidateFsScanCache(event.path);
			const rel = path.relative(normalizedRoot, event.path).split(path.sep).join("/");
			onEvent({ root: normalizedRoot, path: rel, kind: event.type });
		}
	};

	// Unsubscribe can reject (EINVAL) when the watched root was deleted out from
	// under the subscription — the kernel already dropped the inotify watches.
	// Swallow it: the watch is gone either way, and an unhandled rejection here
	// would crash the main process during workspace teardown.
	const teardown = (active: ParcelWatcher.AsyncSubscription) => {
		active.unsubscribe().catch(() => {});
	};

	ParcelWatcher.subscribe(normalizedRoot, callback, { ignore: IGNORE, backend: backendFor(process.platform) }).then(
		ready => {
			// A close() that raced ahead of subscription setup tears it down now.
			if (closed) teardown(ready);
			else subscription = ready;
		},
		() => {
			// Unsupported backend or a root that vanished mid-setup; consumers
			// re-establish on the next workspace switch. Nothing to clean up.
		},
	);

	return {
		close() {
			closed = true;
			if (subscription) {
				teardown(subscription);
				subscription = undefined;
			}
		},
	};
}
