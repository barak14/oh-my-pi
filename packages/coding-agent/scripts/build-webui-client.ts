#!/usr/bin/env bun
/**
 * Build the omp serve web client into dist/webui-client.
 *
 * Mirrors packages/stats/build.ts: Tailwind v4 compile with class-candidate
 * extraction, then a minified Bun.build bundle plus a static index.html.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { compile } from "@tailwindcss/node";

const PACKAGE_ROOT = path.join(import.meta.dir, "..");
const CLIENT_DIR = path.join(PACKAGE_ROOT, "src", "modes", "serve", "client");
const OUT_DIR = path.join(PACKAGE_ROOT, "dist", "webui-client");

/** Extract Tailwind class names from `className="…"` attributes. */
async function extractTailwindClasses(dir: string): Promise<Set<string>> {
	const classes = new Set<string>();
	const classPattern = /className\s*=\s*["'`]([^"'`]+)["'`]/g;

	async function scanDir(currentDir: string): Promise<void> {
		const entries = await fs.readdir(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = path.join(currentDir, entry.name);
			if (entry.isDirectory()) {
				await scanDir(fullPath);
			} else if (entry.isFile() && /\.(tsx|ts|jsx|js)$/.test(entry.name)) {
				const content = await Bun.file(fullPath).text();
				for (const match of content.matchAll(classPattern)) {
					for (const cls of match[1].split(/\s+/)) {
						if (cls) classes.add(cls);
					}
				}
			}
		}
	}

	await scanDir(dir);
	return classes;
}

await fs.rm(OUT_DIR, { recursive: true, force: true });

const sourceCss = await Bun.file(path.join(CLIENT_DIR, "styles.css")).text();
const candidates = await extractTailwindClasses(CLIENT_DIR);
const compiler = await compile(sourceCss, {
	base: CLIENT_DIR,
	onDependency: () => {},
});
await Bun.write(path.join(OUT_DIR, "styles.css"), compiler.build([...candidates]));

const result = await Bun.build({
	entrypoints: [path.join(CLIENT_DIR, "index.tsx")],
	outdir: OUT_DIR,
	minify: true,
	// Without this Bun bundles React's development build (jsxDEV + warnings).
	define: { "process.env.NODE_ENV": '"production"' },
	naming: "[dir]/[name].[ext]",
});

if (!result.success) {
	console.error("Web UI client build failed");
	for (const message of result.logs) {
		console.error(message);
	}
	process.exit(1);
}

const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Oh My Pi</title>
    <link rel="stylesheet" href="styles.css">
</head>
<body>
    <div id="root"></div>
    <script src="index.js" type="module"></script>
</body>
</html>`;

await Bun.write(path.join(OUT_DIR, "index.html"), indexHtml);

console.log(`Web UI client built at ${OUT_DIR}`);
