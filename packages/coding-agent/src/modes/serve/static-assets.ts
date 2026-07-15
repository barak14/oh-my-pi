/**
 * Static asset serving for the omp serve web client.
 *
 * Mirrors the stats dashboard pattern (`packages/stats/src/server.ts`): dev
 * trees build the client on demand into `dist/webui-client`; compiled binaries
 * and the prepacked npm bundle serve from the embedded base64-gzipped-tar
 * archive in `embedded-client.generated.txt`.
 */
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { decodeEmbeddedClientArchive } from "./embedded-client";
import embeddedClientArchiveTxt from "./embedded-client.generated.txt";

const EMBEDDED_CLIENT_ARCHIVE = decodeEmbeddedClientArchive(embeddedClientArchiveTxt);

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..", "..");
const CLIENT_DIR = path.join(import.meta.dir, "client");
const STATIC_DIR = path.join(PACKAGE_ROOT, "dist", "webui-client");
const IS_BUN_COMPILED =
	Boolean(process.env.PI_COMPILED || Bun.env.PI_COMPILED) ||
	import.meta.url.includes("$bunfs") ||
	import.meta.url.includes("~BUN") ||
	import.meta.url.includes("%7EBUN");
// The prepacked npm bundle constant-folds process.env.PI_BUNDLED at build
// time. Like compiled binaries it ships no client sources or prebuilt
// dist/webui-client, so the embedded archive is the only viable asset source.
const IS_PREBUILT = IS_BUN_COMPILED || Boolean(process.env.PI_BUNDLED || Bun.env.PI_BUNDLED);
const USE_EMBEDDED_CLIENT = EMBEDDED_CLIENT_ARCHIVE !== null || IS_PREBUILT;

const EMBEDDED_CLIENT_DIR_ROOT = path.join(os.tmpdir(), "omp-webui-client");
let embeddedClientDirPromise: Promise<string> | null = null;

function sanitizeArchivePath(archivePath: string): string | null {
	const normalized = archivePath.replaceAll("\\", "/").replace(/^\.\//, "");
	if (!normalized || normalized === ".") return null;
	if (normalized.includes("..") || path.isAbsolute(normalized)) return null;
	return normalized;
}

async function extractEmbeddedClientArchive(archiveBytes: Buffer, outputDir: string): Promise<void> {
	const archive = new Bun.Archive(archiveBytes);
	const files = await archive.files();
	const extractRoot = path.resolve(outputDir);

	for (const [archivePath, file] of files) {
		const sanitizedPath = sanitizeArchivePath(archivePath);
		if (!sanitizedPath) continue;
		const destinationPath = path.resolve(extractRoot, sanitizedPath);
		if (!destinationPath.startsWith(extractRoot + path.sep)) {
			throw new Error(`Archive entry escapes extraction directory: ${archivePath}`);
		}
		await Bun.write(destinationPath, file);
	}
}

async function getEmbeddedClientDir(): Promise<string> {
	if (!USE_EMBEDDED_CLIENT) return STATIC_DIR;
	if (embeddedClientDirPromise) return embeddedClientDirPromise;

	if (!EMBEDDED_CLIENT_ARCHIVE) {
		throw new Error(
			"Embedded web UI client bundle missing. Rebuild the omp binary or npm bundle with embedded web UI assets.",
		);
	}

	embeddedClientDirPromise = (async () => {
		const bundleHash = Bun.hash(EMBEDDED_CLIENT_ARCHIVE).toString(16);
		const outputDir = path.join(EMBEDDED_CLIENT_DIR_ROOT, bundleHash);
		const markerPath = path.join(outputDir, "index.html");
		try {
			const marker = await fs.stat(markerPath);
			if (marker.isFile()) return outputDir;
		} catch {}

		await fs.rm(outputDir, { recursive: true, force: true });
		await fs.mkdir(outputDir, { recursive: true });
		await extractEmbeddedClientArchive(EMBEDDED_CLIENT_ARCHIVE, outputDir);
		return outputDir;
	})();

	return embeddedClientDirPromise;
}

async function getLatestMtime(dir: string): Promise<number> {
	let latest = 0;
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return latest;
	}
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			latest = Math.max(latest, await getLatestMtime(fullPath));
		} else if (entry.isFile()) {
			try {
				const stats = await fs.stat(fullPath);
				latest = Math.max(latest, stats.mtimeMs);
			} catch {}
		}
	}
	return latest;
}

/**
 * Dev-tree fallback: (re)build the web client when the built output is
 * missing or older than the client sources. No-op when the embedded archive
 * is in use.
 */
export async function ensureClientBuild(): Promise<void> {
	if (USE_EMBEDDED_CLIENT) return;
	const indexPath = path.join(STATIC_DIR, "index.html");
	const scriptPath = path.join(STATIC_DIR, "index.js");
	const sourceMtime = await getLatestMtime(CLIENT_DIR);

	let shouldBuild = true;
	try {
		const [indexStats, scriptStats] = await Promise.all([fs.stat(indexPath), fs.stat(scriptPath)]);
		if (
			indexStats.isFile() &&
			scriptStats.isFile() &&
			indexStats.mtimeMs >= sourceMtime &&
			scriptStats.mtimeMs >= sourceMtime
		) {
			shouldBuild = false;
		}
	} catch {
		shouldBuild = true;
	}
	if (!shouldBuild) return;

	await fs.rm(STATIC_DIR, { recursive: true, force: true });

	const buildResult = await $`bun scripts/build-webui-client.ts`.cwd(PACKAGE_ROOT).quiet().nothrow();
	if (buildResult.exitCode !== 0) {
		const output = buildResult.text().trim();
		const details = output ? `\n${output}` : "";
		throw new Error(`Failed to build web UI client (exit ${buildResult.exitCode})${details}`);
	}
}

/** Serve a static client asset with SPA fallback to index.html. */
export async function handleStatic(requestPath: string): Promise<Response> {
	const staticDir = await getEmbeddedClientDir();
	const filePath = requestPath === "/" ? "/index.html" : requestPath;
	const fullPath = path.join(staticDir, filePath);
	if (!path.resolve(fullPath).startsWith(path.resolve(staticDir))) {
		return new Response("Not Found", { status: 404 });
	}

	const file = Bun.file(fullPath);
	if (await file.exists()) {
		return new Response(file);
	}

	// SPA fallback
	const index = Bun.file(path.join(staticDir, "index.html"));
	if (await index.exists()) {
		return new Response(index);
	}

	return new Response("Not Found", { status: 404 });
}
