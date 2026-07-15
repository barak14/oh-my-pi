/**
 * SELinux `avc: denied` / `avc: granted` log parser.
 *
 * Pure string-in / AST-out
 * — no I/O, no streaming. AVC denials surface in three line formats
 * depending on capture point; the body of the AVC record itself is stable
 * across all three. We auto-detect by line prefix, strip it, and parse the
 * remainder with one body parser.
 *
 *   - **logcat**    `01-01 00:00:00.000  1234  1234 W audit  : type=1400 audit(0.0:1): avc: denied { read } for pid=…`
 *   - **dmesg**     `[ 12.345] type=1400 audit(0.0:1): avc: denied { read } for pid=…`
 *   - **audit.log** `type=AVC msg=audit(0.0:1): avc: denied { read } for pid=…`
 *
 * Lines without ` avc: ` are silently skipped — most of a captured log is
 * unrelated. Malformed AVC lines (the marker is present but the body
 * can't be fully parsed) emit a `DenialParseDiagnostic`.
 *
 * Out of scope:
 *   - Streaming / line-by-line input.
 *   - ANSI colour stripping (callers strip upstream).
 *   - `audit2allow` output parsing.
 */

import type { Denial, DenialParseDiagnostic, DenialParseResult } from "./types";

export type { Denial, DenialParseDiagnostic, DenialParseResult } from "./types";

/** Marker that anchors every AVC line, regardless of prefix shape. */
const AVC_MARKER = /\bavc:\s+(denied|granted)\b/;

/** Logcat row: `MM-DD HH:MM:SS.mmm  PID  TID L tag: ...`. We slice from `tag:`. */
const LOGCAT_PREFIX = /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}\s+\d+\s+\d+\s+[A-Z]\s+[^:]+:\s+/;

/** Dmesg row: `[   12.345678] ...`. Allow leading whitespace inside the brackets. */
const DMESG_PREFIX = /^\[\s*\d+\.\d+\]\s+/;

/** audit.log row: `type=AVC msg=audit(...): ...`. Body retained from `avc:`. */
const AUDIT_LOG_PREFIX = /^type=[A-Z0-9_]+\s+msg=audit\([^)]*\):\s+/;

function stripLinePrefix(line: string): string {
	let body = line;
	const logcatMatch = body.match(LOGCAT_PREFIX);
	if (logcatMatch !== null) {
		body = body.slice(logcatMatch[0].length);
	} else if (DMESG_PREFIX.test(body)) {
		body = body.replace(DMESG_PREFIX, "");
	} else if (AUDIT_LOG_PREFIX.test(body)) {
		body = body.replace(AUDIT_LOG_PREFIX, "");
	}
	return body;
}

function extractPermissions(body: string, start: number): { permissions: string[]; afterBrace: number } | null {
	const open = body.indexOf("{", start);
	if (open === -1) return null;
	const close = body.indexOf("}", open + 1);
	if (close === -1) return null;
	const inner = body.slice(open + 1, close).trim();
	const permissions = inner.length === 0 ? [] : inner.split(/\s+/).filter(p => p.length > 0);
	return { permissions, afterBrace: close + 1 };
}

/**
 * Parse a `key=value` tail into a map. Supports double-quoted values
 * (`comm="foo bar"`). Stops cleanly at end of string. The audit format
 * never embeds `=` inside an unquoted value, so a permissive scanner
 * suffices.
 */
function parseFields(tail: string): Map<string, string> {
	const fields = new Map<string, string>();
	let i = 0;
	while (i < tail.length) {
		while (i < tail.length && /\s/.test(tail[i] as string)) i++;
		if (i >= tail.length) break;

		const eq = tail.indexOf("=", i);
		if (eq === -1) break;
		const key = tail.slice(i, eq).trim();
		if (key.length === 0 || /\s/.test(key)) {
			i = eq + 1;
			continue;
		}

		const valueStart = eq + 1;
		let value: string;
		if (tail[valueStart] === '"') {
			const closeQuote = tail.indexOf('"', valueStart + 1);
			if (closeQuote === -1) {
				value = tail.slice(valueStart + 1);
				i = tail.length;
			} else {
				value = tail.slice(valueStart + 1, closeQuote);
				i = closeQuote + 1;
			}
		} else {
			let end = valueStart;
			while (end < tail.length && !/\s/.test(tail[end] as string)) end++;
			value = tail.slice(valueStart, end);
			i = end;
		}
		fields.set(key, value);
	}
	return fields;
}

function parseAvcBody(body: string, lineNumber: number, diagnostics: DenialParseDiagnostic[]): Denial | null {
	const markerMatch = body.match(AVC_MARKER);
	if (markerMatch === null) return null;
	const verdict = markerMatch[1] as "denied" | "granted";
	const markerEnd = (markerMatch.index as number) + markerMatch[0].length;

	const perms = extractPermissions(body, markerEnd);
	if (perms === null) {
		diagnostics.push({
			severity: "warning",
			line: lineNumber,
			message: "avc line missing '{ … }' permission block",
		});
		return null;
	}

	const forIdx = body.indexOf(" for ", perms.afterBrace);
	if (forIdx === -1) {
		diagnostics.push({
			severity: "warning",
			line: lineNumber,
			message: "avc line missing 'for' clause",
		});
		return null;
	}
	const tail = body.slice(forIdx + " for ".length);
	const fields = parseFields(tail);

	const scontext = fields.get("scontext");
	const tcontext = fields.get("tcontext");
	const tclass = fields.get("tclass");
	if (scontext === undefined || tcontext === undefined || tclass === undefined) {
		const missing = [
			scontext === undefined ? "scontext" : null,
			tcontext === undefined ? "tcontext" : null,
			tclass === undefined ? "tclass" : null,
		]
			.filter((m): m is string => m !== null)
			.join(", ");
		diagnostics.push({
			severity: "warning",
			line: lineNumber,
			message: `avc line missing required field(s): ${missing}`,
		});
		return null;
	}

	const permissiveField = fields.get("permissive");
	let permissive: boolean;
	if (permissiveField === "1") {
		permissive = true;
	} else if (permissiveField === "0") {
		permissive = false;
	} else if (permissiveField === undefined) {
		permissive = verdict === "granted";
	} else {
		diagnostics.push({
			severity: "warning",
			line: lineNumber,
			message: `avc line has unexpected permissive value '${permissiveField}'; defaulting to false`,
		});
		permissive = false;
	}

	const denial: Denial = {
		scontext,
		tcontext,
		tclass,
		permissions: perms.permissions,
		permissive,
		line: lineNumber,
	};

	const pathField = fields.get("path") ?? fields.get("name");
	if (pathField !== undefined && pathField.length > 0) denial.path = pathField;

	const commField = fields.get("comm");
	if (commField !== undefined && commField.length > 0) denial.comm = commField;

	const pidField = fields.get("pid");
	if (pidField !== undefined) {
		const pid = Number.parseInt(pidField, 10);
		if (Number.isFinite(pid)) denial.pid = pid;
	}

	const devField = fields.get("dev");
	if (devField !== undefined && devField.length > 0) denial.dev = devField;

	const inoField = fields.get("ino");
	if (inoField !== undefined) {
		const ino = Number.parseInt(inoField, 10);
		if (Number.isFinite(ino)) denial.ino = ino;
	}

	return denial;
}

/**
 * Parse a captured log into structured `Denial` records. Auto-detects each
 * line's prefix (logcat / dmesg / audit.log) independently — mixed inputs
 * (a paste containing both dmesg and logcat) are handled cleanly.
 */
export function parseDenialLog(text: string): DenialParseResult {
	const denials: Denial[] = [];
	const diagnostics: DenialParseDiagnostic[] = [];
	const rawLines = text.split("\n");
	for (let i = 0; i < rawLines.length; i++) {
		const line = rawLines[i] as string;
		if (line.trim().length === 0) continue;
		const body = stripLinePrefix(line);
		const denial = parseAvcBody(body, i + 1, diagnostics);
		if (denial !== null) denials.push(denial);
	}
	return { denials, diagnostics };
}
