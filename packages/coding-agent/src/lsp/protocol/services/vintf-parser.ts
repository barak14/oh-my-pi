/**
 * VINTF manifest parser — extract `<hal>` declarations from vendor and
 * framework `manifest.xml` files.
 *
 * We deliberately don't pull in a full XML DOM dep. The vintf format is
 * shallow and well-formed in practice; a small tag-pair scanner is enough
 * to pull the fields we need (`<hal>` block + nested `<name>` /
 * `<transport>` / `<version>` / `<interface><name>` /
 * `<interface><instance>`). Malformed tags surface as diagnostics; we
 * don't try to recover invariants.
 *
 * Pure function: string → typed AST. No I/O.
 */

import type { HalDeclaration, HalInterface, ParseDiagnostic, VintfParseResult } from "./types";

/** 1-based line number for a 0-based string offset. */
function lineAt(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < text.length; i++) {
		if (text[i] === "\n") line++;
	}
	return line;
}

/**
 * Pull the inner-text of `<tag>…</tag>` starting at or after `from`. Returns
 * null when the tag is missing or unterminated. Trims surrounding whitespace
 * on the captured text.
 */
function innerText(text: string, tag: string, from = 0): { value: string; end: number } | null {
	const open = `<${tag}`;
	const close = `</${tag}>`;
	const openIdx = text.indexOf(open, from);
	if (openIdx < 0) return null;
	const openEnd = text.indexOf(">", openIdx);
	if (openEnd < 0) return null;
	const closeIdx = text.indexOf(close, openEnd);
	if (closeIdx < 0) return null;
	return { value: text.slice(openEnd + 1, closeIdx).trim(), end: closeIdx + close.length };
}

/** Pull every inner-text occurrence of `<tag>…</tag>` between `from` and `to`. */
function innerTextAll(text: string, tag: string, from: number, to: number): string[] {
	const out: string[] = [];
	let cursor = from;
	while (cursor < to) {
		const hit = innerText(text.slice(0, to), tag, cursor);
		if (!hit) break;
		out.push(hit.value);
		cursor = hit.end;
	}
	return out;
}

/**
 * Parse the `<hal …>` opening tag's attributes. Returns `{ format, tagEnd }`
 * — `tagEnd` is the offset of the `>` character.
 */
function parseHalOpenTag(
	text: string,
	startIdx: number,
): { format: "hidl" | "aidl" | "native"; tagEnd: number } | null {
	const tagEnd = text.indexOf(">", startIdx);
	if (tagEnd < 0) return null;
	const tagBody = text.slice(startIdx, tagEnd + 1);
	const formatMatch = /\bformat\s*=\s*"([^"]+)"/i.exec(tagBody);
	const raw = formatMatch?.[1]?.toLowerCase();
	const format: "hidl" | "aidl" | "native" = raw === "aidl" || raw === "native" ? raw : "hidl";
	return { format, tagEnd };
}

function makeHal(
	format: "hidl" | "aidl" | "native",
	name: string,
	transport: string | undefined,
	version: string | undefined,
	interfaces: HalInterface[],
	line: number,
): HalDeclaration {
	if (format === "native") {
		return { format, name, version, interfaces, line, transport: undefined };
	}
	return { format, name, transport, version, interfaces, line };
}

/**
 * Parse a manifest.xml text into the list of `<hal>` declarations it
 * declares. Other top-level tags (`<sepolicy>`, `<vendor-ndk>`, `<kernel>`,
 * etc.) are ignored. `file` is used to label diagnostics; no I/O.
 */
export function parseVintfManifest(text: string, file: string): VintfParseResult {
	const hals: HalDeclaration[] = [];
	const diagnostics: ParseDiagnostic[] = [];

	const manifestOpen = /<manifest\b[^>]*>/i.exec(text);
	let manifestType: string | undefined;
	if (manifestOpen) {
		const t = /\btype\s*=\s*"([^"]+)"/i.exec(manifestOpen[0])?.[1];
		if (t) manifestType = t;
	}

	const halOpenRe = /<hal\b/gi;
	let match: RegExpExecArray | null = halOpenRe.exec(text);
	while (match !== null) {
		const startIdx = match.index;
		const line = lineAt(text, startIdx);
		const openInfo = parseHalOpenTag(text, startIdx);
		if (!openInfo) {
			diagnostics.push({
				severity: "warning",
				file,
				line,
				message: `unterminated <hal …> opening tag`,
			});
			match = halOpenRe.exec(text);
			continue;
		}
		const closeIdx = text.indexOf("</hal>", openInfo.tagEnd);
		if (closeIdx < 0) {
			diagnostics.push({
				severity: "warning",
				file,
				line,
				message: `<hal> at line ${line} has no </hal> close`,
			});
			halOpenRe.lastIndex = openInfo.tagEnd;
			match = halOpenRe.exec(text);
			continue;
		}
		// Detect missing close-tag where a new `<hal>` opens before the
		// current block's `</hal>` does. Vintf doesn't nest hals.
		halOpenRe.lastIndex = openInfo.tagEnd;
		const nextOpener = halOpenRe.exec(text);
		halOpenRe.lastIndex = openInfo.tagEnd;
		if (nextOpener && nextOpener.index < closeIdx) {
			diagnostics.push({
				severity: "warning",
				file,
				line,
				message: `<hal> at line ${line} has no </hal> close before the next <hal> opener`,
			});
			halOpenRe.lastIndex = nextOpener.index;
			match = halOpenRe.exec(text);
			continue;
		}
		const blockStart = openInfo.tagEnd + 1;
		const blockEnd = closeIdx;
		const block = text.slice(blockStart, blockEnd);

		const nameHit = innerText(block, "name");
		if (!nameHit || nameHit.value.length === 0) {
			diagnostics.push({
				severity: "warning",
				file,
				line,
				message: `<hal> at line ${line} has no <name> child`,
			});
			halOpenRe.lastIndex = closeIdx + "</hal>".length;
			match = halOpenRe.exec(text);
			continue;
		}
		const name = nameHit.value;

		const transportHit = innerText(block, "transport");
		const transport = transportHit?.value || undefined;
		const versionHit = innerText(block, "version");
		const version = versionHit?.value || undefined;

		const interfaces: HalInterface[] = [];
		const ifaceRe = /<interface\b[^>]*>/gi;
		let ifaceMatch: RegExpExecArray | null = ifaceRe.exec(block);
		while (ifaceMatch !== null) {
			const ifaceTagEnd = block.indexOf(">", ifaceMatch.index);
			if (ifaceTagEnd < 0) {
				ifaceMatch = ifaceRe.exec(block);
				continue;
			}
			const ifaceClose = block.indexOf("</interface>", ifaceTagEnd);
			if (ifaceClose < 0) {
				ifaceMatch = ifaceRe.exec(block);
				continue;
			}
			const inner = block.slice(ifaceTagEnd + 1, ifaceClose);
			const ifaceName = innerText(inner, "name")?.value;
			const instances = innerTextAll(inner, "instance", 0, inner.length);
			if (ifaceName) interfaces.push({ name: ifaceName, instances });
			ifaceRe.lastIndex = ifaceClose + "</interface>".length;
			ifaceMatch = ifaceRe.exec(block);
		}

		hals.push(makeHal(openInfo.format, name, transport, version, interfaces, line));

		halOpenRe.lastIndex = closeIdx + "</hal>".length;
		match = halOpenRe.exec(text);
	}

	return { hals, manifestType, diagnostics };
}
