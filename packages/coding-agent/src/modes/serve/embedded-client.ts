/**
 * Embedded web UI client archive handling.
 *
 * `embedded-client.generated.txt` holds the base64 of a gzipped tar of the
 * built web client (`dist/webui-client`). It is populated by `gen:webui` for
 * compiled binaries and the prepacked npm bundle, and reset to an empty file
 * afterwards so the dev tree keeps building the client from source.
 */

/**
 * Decode the generated archive text.
 *
 * Returns `null` when the content is blank or not a raw gzip archive encoded
 * as base64 — blank placeholders must be treated as "no archive embedded"
 * rather than decoded into garbage bytes.
 */
export function decodeEmbeddedClientArchive(txt: string): Buffer | null {
	const normalized = txt.replaceAll(/\s+/g, "");
	if (!normalized) return null;
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null;
	const archiveBytes = Buffer.from(normalized, "base64");
	if (archiveBytes[0] !== 0x1f || archiveBytes[1] !== 0x8b) return null;
	return archiveBytes;
}
