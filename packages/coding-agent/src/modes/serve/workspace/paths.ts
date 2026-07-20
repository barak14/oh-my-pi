import * as path from "node:path";

/**
 * Resolve `relative` against `root` and reject any path that escapes the
 * workspace root (via `..`, absolute paths, or symlink-style traversal in the
 * literal path). Returns the absolute resolved path.
 *
 * This is the single choke point for every fs/git capability: callers pass a
 * workspace `root` plus a client-supplied relative path, and never touch the
 * filesystem with an unchecked path.
 */
export function resolveInside(root: string, relative: string): string {
	const normalizedRoot = path.resolve(root);
	const resolved = path.resolve(normalizedRoot, relative);
	const rel = path.relative(normalizedRoot, resolved);
	if (rel === "") return resolved;
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		throw new PathEscapeError(root, relative);
	}
	return resolved;
}

/** Thrown when a client-supplied path resolves outside its workspace root. */
export class PathEscapeError extends Error {
	constructor(
		readonly root: string,
		readonly requested: string,
	) {
		super(`path escapes workspace root: ${requested}`);
		this.name = "PathEscapeError";
	}
}
