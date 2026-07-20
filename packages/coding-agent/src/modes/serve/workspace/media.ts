/**
 * Image detection shared by the native host (fs/git services) and the renderer
 * (editor preview + git image diff), so all three agree on what counts as an
 * inline-previewable image and which MIME to tag it with.
 */

/** Extensions the desktop client previews and diffs as images, mapped to MIME. */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	bmp: "image/bmp",
	ico: "image/x-icon",
	avif: "image/avif",
};

/** MIME type for an image path, or `null` when the extension is not a known image. */
export function imageMimeForPath(filePath: string): string | null {
	const name = (filePath.split("/").at(-1) ?? filePath).toLowerCase();
	const ext = name.includes(".") ? name.split(".").at(-1) : undefined;
	return (ext && IMAGE_MIME_BY_EXT[ext]) ?? null;
}
