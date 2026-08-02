import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { MetaEntry, MetaPatch } from "@omp-desktop/protocol";

export const DEFAULT_META_ENTRY: MetaEntry = {
	archived: false,
	pinned: false,
	lastReadAt: null,
	lastReadCount: null,
};

interface StoredWorkspaceMeta {
	roots: Record<string, Record<string, MetaEntry>>;
}

export function workspaceMetaPath(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "desktop-meta.json");
}

export function normalizeMetaRoot(root: string): string {
	return path.resolve(root);
}

function isMetaEntry(value: unknown): value is MetaEntry {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.archived === "boolean" &&
		typeof record.pinned === "boolean" &&
		(record.lastReadAt === null || typeof record.lastReadAt === "number") &&
		(record.lastReadCount === null || record.lastReadCount === undefined || typeof record.lastReadCount === "number")
	);
}

function sanitizeStored(value: unknown): StoredWorkspaceMeta {
	if (!value || typeof value !== "object" || !("roots" in value)) return { roots: {} };
	const roots = value.roots;
	if (!roots || typeof roots !== "object") return { roots: {} };
	const sanitized: StoredWorkspaceMeta = { roots: {} };
	for (const [root, entries] of Object.entries(roots as Record<string, unknown>)) {
		if (!entries || typeof entries !== "object") continue;
		const normalizedRoot = normalizeMetaRoot(root);
		const sanitizedEntries: Record<string, MetaEntry> = {};
		for (const [sessionPath, entry] of Object.entries(entries as Record<string, unknown>)) {
			if (isMetaEntry(entry))
				sanitizedEntries[sessionPath] = { ...entry, lastReadCount: entry.lastReadCount ?? null };
		}
		if (Object.keys(sanitizedEntries).length > 0) sanitized.roots[normalizedRoot] = sanitizedEntries;
	}
	return sanitized;
}

function applyPatch(entry: MetaEntry, patch: MetaPatch): MetaEntry {
	return {
		archived: patch.archived ?? entry.archived,
		pinned: patch.pinned ?? entry.pinned,
		lastReadAt: patch.lastReadAt === undefined ? entry.lastReadAt : patch.lastReadAt,
		lastReadCount: patch.lastReadCount === undefined ? entry.lastReadCount : patch.lastReadCount,
	};
}

export class WorkspaceMetaStore {
	readonly path: string;
	#loaded: Promise<StoredWorkspaceMeta> | null = null;
	#writeQueue: Promise<void> = Promise.resolve();

	constructor(filePath: string = workspaceMetaPath()) {
		this.path = filePath;
	}

	async list(root: string): Promise<Record<string, MetaEntry>> {
		const data = await this.#load();
		const entries = data.roots[normalizeMetaRoot(root)] ?? {};
		return Object.fromEntries(Object.entries(entries).map(([sessionPath, entry]) => [sessionPath, { ...entry }]));
	}

	async update(root: string, sessionPath: string, patch: MetaPatch): Promise<MetaEntry> {
		const data = await this.#load();
		const normalizedRoot = normalizeMetaRoot(root);
		data.roots[normalizedRoot] ??= {};
		const rootEntries = data.roots[normalizedRoot];
		const next = applyPatch(rootEntries[sessionPath] ?? DEFAULT_META_ENTRY, patch);
		rootEntries[sessionPath] = next;
		await this.#persist(data);
		return { ...next };
	}

	async #load(): Promise<StoredWorkspaceMeta> {
		this.#loaded ??= (async () => {
			try {
				const raw = await fs.readFile(this.path, "utf8");
				return sanitizeStored(JSON.parse(raw));
			} catch (error) {
				if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { roots: {} };
				throw error;
			}
		})();
		return this.#loaded;
	}

	async #persist(data: StoredWorkspaceMeta): Promise<void> {
		const body = `${JSON.stringify(data, null, 2)}\n`;
		const write = async () => {
			await fs.mkdir(path.dirname(this.path), { recursive: true });
			const tmp = path.join(
				path.dirname(this.path),
				`.${path.basename(this.path)}.${process.pid}.${Date.now()}.tmp`,
			);
			await fs.writeFile(tmp, body, { encoding: "utf8", mode: 0o600 });
			await fs.rename(tmp, this.path);
		};
		this.#writeQueue = this.#writeQueue.then(write, write);
		await this.#writeQueue;
	}
}
