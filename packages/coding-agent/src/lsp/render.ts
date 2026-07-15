/**
 * LSP Tool TUI Rendering
 *
 * Renders LSP tool calls and results in the TUI with:
 * - Syntax-highlighted hover information
 * - Color-coded diagnostics by severity
 * - Grouped references and symbols
 * - Collapsible/expandable views
 */
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { RenderResultOptions } from "@oh-my-pi/pi-agent-core";
import { type Component, Text } from "@oh-my-pi/pi-tui";
import { getLanguageFromPath, highlightCode as highlightThemeCode, type Theme } from "../modes/theme/theme";
import {
	formatExpandHint,
	formatMoreItems,
	formatStatusIcon,
	PREVIEW_LIMITS,
	replaceTabs,
	shortenPath,
	TRUNCATE_LENGTHS,
	truncateToWidth,
} from "../tools/render-utils";
import { renderStatusLine } from "../tui";
import { CachedOutputBlock, markFramedBlockComponent } from "../tui/output-block";
import type { CallHierarchyNode, CallHierarchyResult } from "./call-hierarchy";
import type { CallSitesWithArgResult } from "./call-sites-with-arg";
import type { ChangedSymbolsResult } from "./changed-symbols";
import type { GraphNode } from "./graph/reader";
import type { FallThroughResult, GraphResult } from "./graph/render";
import type { Staleness } from "./graph/staleness";
import type { WatcherStatus } from "./graph/watcher";
import type { HowUsedResult } from "./how-used";
import type { InspectResult } from "./inspect";
import type { FetchSectionResult } from "./markdown/fetch-section";
import type { FrontmatterQueryResult } from "./markdown/frontmatter-query";
import type { CodeBlock } from "./markdown/parse";
import { wordCountByHeadingLine } from "./markdown/word-count";
import type { ModuleEntry, ModuleIndex } from "./protocol/android-bp/types";
import type { BuildGraph } from "./protocol/build-graph/types";
import type { CompdbStatus } from "./protocol/clangd/types";
import type { ClassLookupResult } from "./protocol/class-index/types";
import type { GradleSourceResolution } from "./protocol/gradle/types";
import type { DeclaredDependency, MavenCoord } from "./protocol/maven/types";
import type { DenialAnalysis, DenialParseDiagnostic } from "./protocol/sepolicy/types";
import type { ServiceInfo } from "./protocol/services/types";
import type { ClassifiedReference } from "./references-classify";
import type { ReferenceWithContext } from "./references-context";
import type { TestsForResult } from "./tests-for";
import type { Location, LspParams, LspToolDetails } from "./types";

// =============================================================================
// Call Rendering
// =============================================================================

/**
 * Render the LSP tool call in the TUI.
 * Shows: "lsp <operation> <file/filecount>"
 */
function sanitizeInlineText(value: string): string {
	return replaceTabs(value).replaceAll(/\r?\n/g, " ");
}

function isMarkdownPath(file: string | undefined): file is string {
	if (!file) return false;
	const lower = file.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".markdown");
}

function loadMarkdownWordCounts(file: string): Map<number, number> | null {
	try {
		const content = readFileSync(resolvePath(file), "utf-8");
		return wordCountByHeadingLine(content);
	} catch {
		return null;
	}
}

/** Classify a parsed markdown diagnostic by its message/code attribution. */
type MarkdownDiagnosticClass = "broken-link" | "duplicate-heading" | "other";

function classifyMarkdownDiagnostic(item: ParsedDiagnostic): MarkdownDiagnosticClass | null {
	const fileLooksMarkdown = isMarkdownPath(item.file);
	const sourceMatch = item.message.match(/^\[([^\]]+)\]\s*/);
	const source = sourceMatch?.[1] ?? "";
	const fromMarksman = source.toLowerCase() === "marksman";
	if (!fileLooksMarkdown && !fromMarksman) return null;
	const codeMatch = item.message.match(/\(([^)]+)\)\s*$/);
	const code = (codeMatch?.[1] ?? "").toLowerCase();
	const messageBody = item.message.toLowerCase();
	if (code.includes("link") || messageBody.includes("broken link") || messageBody.includes("not found")) {
		return "broken-link";
	}
	if (code.includes("duplicate") || code.includes("heading") || messageBody.includes("duplicate")) {
		return "duplicate-heading";
	}
	return "other";
}

export function renderCall(args: LspParams, _options: RenderResultOptions, theme: Theme): Text {
	const actionLabel = (args.action ?? "request").replace(/_/g, " ");
	const queryPreview = args.query ? truncateToWidth(args.query, TRUNCATE_LENGTHS.SHORT) : undefined;
	const symbolPreview = args.symbol
		? truncateToWidth(sanitizeInlineText(args.symbol), TRUNCATE_LENGTHS.SHORT)
		: undefined;

	let target: string | undefined;
	let hasFileTarget = false;

	if (args.file) {
		target = shortenPath(args.file);
		hasFileTarget = true;
	}

	if (hasFileTarget && args.line !== undefined) {
		target += `:${args.line}`;
		if (symbolPreview) {
			target += ` (${symbolPreview})`;
		}
	} else if (!target && args.line !== undefined) {
		target = `line ${args.line}`;
		if (symbolPreview) {
			target += ` (${symbolPreview})`;
		}
	}

	const meta: string[] = [];
	if (queryPreview && target) meta.push(`query:${queryPreview}`);
	if (args.new_name) meta.push(`new:${args.new_name}`);
	if (args.apply !== undefined) meta.push(`apply:${args.apply ? "true" : "false"}`);

	const descriptionParts = [actionLabel];
	if (target) {
		descriptionParts.push(target);
	} else if (queryPreview) {
		descriptionParts.push(queryPreview);
	}

	const text = renderStatusLine(
		{
			icon: "pending",
			title: "LSP",
			description: descriptionParts.join(" "),
			meta,
		},
		theme,
	);

	return new Text(text, 0, 0);
}

// =============================================================================
// Result Rendering
// =============================================================================

/**
 * Render LSP tool result with intelligent formatting based on result type.
 * Detects hover, diagnostics, references, symbols, etc. and formats accordingly.
 */
export function renderResult(
	result: { content: Array<{ type: string; text?: string }>; details?: LspToolDetails; isError?: boolean },
	options: RenderResultOptions,
	theme: Theme,
	args?: LspParams,
): Component {
	const content = result.content?.[0];
	if (content?.type !== "text" || !("text" in content) || !content.text) {
		const icon = formatStatusIcon("warning", theme, options.spinnerFrame);
		const header = `${icon} LSP`;
		return new Text([header, theme.fg("dim", "No result")].join("\n"), 0, 0);
	}

	const text = content.text;

	// Structured JSON result (schema: 1) — emitted by inspect and call_hierarchy.
	// Route to dedicated renderers before the pattern-matching path below.
	if (text.startsWith('{"schema":1,')) {
		try {
			const parsed = JSON.parse(text) as { schema: number; action?: string };
			if (parsed.schema === 1) {
				if (parsed.action === "inspect")
					return renderInspectResult(parsed as InspectResult, result, options, theme, args);
				if (parsed.action === "call_hierarchy")
					return renderCallHierarchyResult(parsed as CallHierarchyResult, result, options, theme, args);
			}
		} catch {
			// Malformed JSON — fall through to generic renderer.
		}
	}

	const lines = text.split("\n");

	// Static type detection (result content doesn't change between renders)
	const codeBlockMatch = text.match(/```(\w*)\n([\s\S]*?)```/);
	const errorMatch = text.match(/(\d+)\s+error\(s\)/);
	const warningMatch = text.match(/(\d+)\s+warning\(s\)/);
	const refMatch = text.match(/(\d+)\s+reference\(s\)/);
	const symbolsMatch = text.match(/Symbols in (.+):/);
	const hasStatusError = text.includes(theme.status.error);

	// Static request info
	const request = args ?? result.details?.request;
	const requestLines: string[] = [];
	if (request?.file) {
		requestLines.push(theme.fg("toolOutput", request.file));
	}
	if (request?.line !== undefined) {
		requestLines.push(theme.fg("dim", `line ${request.line}`));
	}
	if (request?.symbol) {
		requestLines.push(theme.fg("dim", `symbol: ${sanitizeInlineText(request.symbol)}`));
	}
	if (request?.query) requestLines.push(theme.fg("dim", `query: ${request.query}`));
	if (request?.new_name) requestLines.push(theme.fg("dim", `new name: ${request.new_name}`));
	if (request?.apply !== undefined) requestLines.push(theme.fg("dim", `apply: ${request.apply ? "true" : "false"}`));

	const outputBlock = new CachedOutputBlock();
	// Markdown render adjustments — compute lazily once, regardless of how
	// many times render() is called.
	const symbolsFile = symbolsMatch?.[1] ?? request?.file;
	const markdownWordCounts: Map<number, number> | null = isMarkdownPath(symbolsFile)
		? loadMarkdownWordCounts(symbolsFile)
		: null;

	return markFramedBlockComponent({
		render(width: number): readonly string[] {
			// Read mutable state at render time
			const { expanded, isPartial, spinnerFrame } = options;

			// Determine label, state, bodyLines based on type + current expanded
			let label = "Result";
			let state: "success" | "warning" | "error" = "success";
			let bodyLines: string[] = [];

			if (codeBlockMatch) {
				label = "Hover";
				bodyLines = renderHover(codeBlockMatch, text, lines, expanded, theme);
			} else if (errorMatch || warningMatch || hasStatusError) {
				label = "Diagnostics";
				const errorCount = errorMatch ? Number.parseInt(errorMatch[1], 10) : 0;
				const warnCount = warningMatch ? Number.parseInt(warningMatch[1], 10) : 0;
				state = errorCount > 0 ? "error" : warnCount > 0 ? "warning" : "success";
				bodyLines = renderDiagnostics(errorMatch, warningMatch, lines, expanded, theme);
			} else if (refMatch) {
				label = "References";
				bodyLines = renderReferences(refMatch, lines, expanded, theme);
			} else if (symbolsMatch) {
				label = "Symbols";
				bodyLines = renderSymbols(symbolsMatch, lines, expanded, theme, markdownWordCounts ?? undefined);
			} else if (result.details?.action === "diagnostics" && text === "OK") {
				label = "Diagnostics";
				state = "success";
				bodyLines = [`${theme.styledSymbol("tool.lsp", "accent")} ${theme.fg("dim", "OK")}`];
			} else {
				label = "Response";
				bodyLines = renderGeneric(text, lines, expanded, theme);
			}

			const actionLabel = (request?.action ?? result.details?.action ?? label.toLowerCase()).replace(/_/g, " ");
			const isSuccess = !isPartial && !result.isError;
			const icon = isSuccess
				? theme.styledSymbol("tool.lsp", "accent")
				: formatStatusIcon(isPartial ? "running" : "error", theme, spinnerFrame);
			const header = `${icon} LSP ${actionLabel}`;

			return outputBlock.render(
				{
					header,
					state,
					sections: [
						...(requestLines.length > 0 ? [{ lines: requestLines }] : []),
						{ label: theme.fg("toolTitle", "Response"), lines: bodyLines },
					],
					width,
					applyBg: false,
				},
				theme,
			);
		},
		invalidate() {
			outputBlock.invalidate();
		},
	});
}

// =============================================================================
// Hover Rendering
// =============================================================================

/**
 * Render hover information with syntax-highlighted code blocks.
 */
function renderHover(
	codeBlockMatch: RegExpMatchArray,
	fullText: string,
	_lines: string[],
	expanded: boolean,
	theme: Theme,
): string[] {
	const lang = codeBlockMatch[1] || "";
	const code = codeBlockMatch[2].trim();
	const codeStart = codeBlockMatch.index ?? 0;
	const beforeCode = fullText.slice(0, codeStart).trimEnd();
	const afterCode = fullText.slice(fullText.indexOf("```", 3) + 3).trim();

	const codeLines = highlightThemeCode(code, lang, theme);
	const icon = theme.styledSymbol("status.info", "accent");
	const langLabel = lang ? theme.fg("mdCodeBlockBorder", ` ${lang}`) : "";

	if (expanded) {
		const h = theme.boxRound.horizontal;
		const v = theme.boxRound.vertical;
		const top = `${theme.boxRound.topLeft}${h.repeat(3)}`;
		const bottom = `${theme.boxRound.bottomLeft}${h.repeat(3)}`;
		let output = `${icon}${langLabel}`;
		if (beforeCode) {
			for (const line of beforeCode.split("\n")) {
				output += `\n ${theme.fg("muted", line)}`;
			}
		}
		output += `\n ${theme.fg("mdCodeBlockBorder", top)}`;
		for (const line of codeLines) {
			output += `\n ${theme.fg("mdCodeBlockBorder", v)} ${line}`;
		}
		output += `\n ${theme.fg("mdCodeBlockBorder", bottom)}`;
		if (afterCode) {
			output += `\n ${theme.fg("muted", afterCode)}`;
		}
		return output.split("\n");
	}

	// Collapsed view
	const firstCodeLine = codeLines[0] || "";
	const hasMore = codeLines.length > 1 || Boolean(afterCode) || Boolean(beforeCode);
	const expandHint = formatExpandHint(theme, expanded, hasMore);

	let output = `${icon}${langLabel}${expandHint}`;
	if (beforeCode) {
		const preview = truncateToWidth(beforeCode, TRUNCATE_LENGTHS.TITLE);
		output += `\n ${theme.fg("dim", theme.tree.branch)} ${theme.fg("muted", preview)}`;
	}
	const h = theme.boxRound.horizontal;
	const v = theme.boxRound.vertical;
	const bottom = `${theme.boxRound.bottomLeft}${h.repeat(3)}`;
	output += `\n ${theme.fg("mdCodeBlockBorder", v)} ${firstCodeLine}`;

	if (codeLines.length > 1) {
		output += `\n ${theme.fg("mdCodeBlockBorder", v)} ${theme.fg("muted", `… ${codeLines.length - 1} more lines`)}`;
	}

	if (afterCode) {
		const docPreview = truncateToWidth(afterCode, TRUNCATE_LENGTHS.TITLE);
		output += `\n ${theme.fg("dim", theme.tree.last)} ${theme.fg("muted", docPreview)}`;
	} else {
		output += `\n ${theme.fg("mdCodeBlockBorder", bottom)}`;
	}

	return output.split("\n");
}

// =============================================================================
// Diagnostics Rendering
// =============================================================================

function formatDiagnosticLocation(file: string, line: string | number, col: string | number, theme: Theme): string {
	const lang = getLanguageFromPath(file);
	const icon = theme.fg("muted", theme.getLangIcon(lang));
	return `${icon} ${file}:${line}:${col}`;
}

/**
 * Render diagnostics with color-coded severity.
 */
function renderDiagnostics(
	errorMatch: RegExpMatchArray | null,
	warningMatch: RegExpMatchArray | null,
	lines: string[],
	expanded: boolean,
	theme: Theme,
): string[] {
	const errorCount = errorMatch ? Number.parseInt(errorMatch[1], 10) : 0;
	const warnCount = warningMatch ? Number.parseInt(warningMatch[1], 10) : 0;

	const icon =
		errorCount > 0
			? theme.styledSymbol("status.error", "error")
			: warnCount > 0
				? theme.styledSymbol("status.warning", "warning")
				: theme.styledSymbol("tool.lsp", "accent");

	const meta: string[] = [];
	if (errorCount > 0) meta.push(`${errorCount} error${errorCount !== 1 ? "s" : ""}`);
	if (warnCount > 0) meta.push(`${warnCount} warning${warnCount !== 1 ? "s" : ""}`);
	if (meta.length === 0) meta.push("No issues");

	const diagLines = lines.filter(l => l.includes(theme.status.error) || /:\d+:\d+/.test(l));
	const parsedDiagnostics = diagLines
		.map(line => parseDiagnosticLine(line))
		.filter((diag): diag is ParsedDiagnostic => diag !== null);
	const fallbackDiagnostics: RawDiagnostic[] = diagLines.map(line => ({
		raw: sanitizeDiagnosticDisplayText(line.trim()),
	}));

	// Pre-compute markdown classifications. When any markdown diagnostics
	// are present, expanded view groups them by source doc + class. Other
	// items render normally underneath. Collapsed view is unchanged.
	const markdownClassified: { item: ParsedDiagnostic; cls: MarkdownDiagnosticClass }[] = [];
	const nonMarkdownItems: ParsedDiagnostic[] = [];
	for (const item of parsedDiagnostics) {
		const cls = classifyMarkdownDiagnostic(item);
		if (cls) markdownClassified.push({ item, cls });
		else nonMarkdownItems.push(item);
	}
	const hasMarkdownGrouping = expanded && markdownClassified.length > 0;

	if (expanded) {
		let output = `${icon} ${theme.fg("dim", meta.join(theme.sep.dot))}`;

		if (hasMarkdownGrouping) {
			const byFile = new Map<string, { item: ParsedDiagnostic; cls: MarkdownDiagnosticClass }[]>();
			const fileOrder: string[] = [];
			for (const entry of markdownClassified) {
				if (!byFile.has(entry.item.file)) {
					byFile.set(entry.item.file, []);
					fileOrder.push(entry.item.file);
				}
				byFile.get(entry.item.file)!.push(entry);
			}
			const fileCount = fileOrder.length;
			for (let f = 0; f < fileCount; f++) {
				const file = fileOrder[f];
				const isLastFile = f === fileCount - 1 && nonMarkdownItems.length === 0;
				const fileBranch = isLastFile ? theme.tree.last : theme.tree.branch;
				const fileVert = isLastFile ? "   " : `${theme.tree.vertical}  `;
				const entries = byFile.get(file)!;
				output += `\n ${theme.fg("dim", fileBranch)} ${theme.fg("accent", replaceTabs(file))} ${theme.fg("dim", `(${entries.length})`)}`;
				const byClass = new Map<MarkdownDiagnosticClass, ParsedDiagnostic[]>();
				const classOrder: MarkdownDiagnosticClass[] = [];
				for (const e of entries) {
					if (!byClass.has(e.cls)) {
						byClass.set(e.cls, []);
						classOrder.push(e.cls);
					}
					byClass.get(e.cls)!.push(e.item);
				}
				for (let c = 0; c < classOrder.length; c++) {
					const cls = classOrder[c];
					const isLastClass = c === classOrder.length - 1;
					const classBranch = isLastClass ? theme.tree.last : theme.tree.branch;
					const classVert = isLastClass ? "   " : `${theme.tree.vertical}  `;
					const classItems = byClass.get(cls)!;
					output += `\n ${theme.fg("dim", fileVert)}${theme.fg("dim", classBranch)} ${theme.fg("toolTitle", cls)} ${theme.fg("dim", `(${classItems.length})`)}`;
					for (let i = 0; i < classItems.length; i++) {
						const item = classItems[i];
						const isLastItem = i === classItems.length - 1;
						const itemBranch = isLastItem ? theme.tree.last : theme.tree.branch;
						const severityColor = severityToColor(item.severity);
						const location = `${item.file}:${item.line}:${item.col}`;
						output += `\n ${theme.fg("dim", fileVert)}${theme.fg("dim", classVert)}${theme.fg("dim", itemBranch)} ${theme.fg(severityColor, location)} ${theme.fg("muted", truncateToWidth(replaceTabs(item.message), TRUNCATE_LENGTHS.LINE))}`;
					}
				}
			}
		}

		// Non-markdown (or unparsed) items: existing flat list.
		const items: DiagnosticItem[] = hasMarkdownGrouping
			? nonMarkdownItems
			: parsedDiagnostics.length > 0
				? parsedDiagnostics
				: fallbackDiagnostics;
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			const isLast = i === items.length - 1;
			const branch = isLast ? theme.tree.last : theme.tree.branch;
			const detailPrefix = isLast ? "   " : `${theme.tree.vertical}  `;
			if ("raw" in item) {
				output += `\n ${theme.fg("dim", branch)} ${theme.fg("muted", item.raw)}`;
				continue;
			}
			const severityColor = severityToColor(item.severity);
			const location = formatDiagnosticLocation(item.file, item.line, item.col, theme);
			output += `\n ${theme.fg("dim", branch)} ${theme.fg(severityColor, location)} ${theme.fg(
				"dim",
				`[${item.severity}]`,
			)}`;
			if (item.message) {
				output += `\n ${theme.fg("dim", detailPrefix)}${theme.fg(
					"muted",
					truncateToWidth(item.message, TRUNCATE_LENGTHS.LINE),
				)}`;
			}
		}
		return output.split("\n");
	}

	// Collapsed view
	const previewItems: DiagnosticItem[] =
		parsedDiagnostics.length > 0 ? parsedDiagnostics.slice(0, 3) : fallbackDiagnostics.slice(0, 3);
	const remaining =
		(parsedDiagnostics.length > 0 ? parsedDiagnostics.length : fallbackDiagnostics.length) - previewItems.length;
	const expandHint = formatExpandHint(theme, expanded, remaining > 0);
	let output = `${icon} ${theme.fg("dim", meta.join(theme.sep.dot))}${expandHint}`;
	for (let i = 0; i < previewItems.length; i++) {
		const item = previewItems[i];
		const isLast = i === previewItems.length - 1 && remaining <= 0;
		const branch = isLast ? theme.tree.last : theme.tree.branch;
		if ("raw" in item) {
			output += `\n ${theme.fg("dim", branch)} ${theme.fg("muted", item.raw)}`;
			continue;
		}
		const severityColor = severityToColor(item.severity);
		const location = formatDiagnosticLocation(item.file, item.line, item.col, theme);
		const message = item.message
			? ` ${theme.fg("muted", truncateToWidth(item.message, TRUNCATE_LENGTHS.CONTENT))}`
			: "";
		output += `\n ${theme.fg("dim", branch)} ${theme.fg(severityColor, location)}${message}`;
	}
	if (remaining > 0) {
		output += `\n ${theme.fg("dim", theme.tree.last)} ${theme.fg("muted", `… ${remaining} more`)}`;
	}

	return output.split("\n");
}

// =============================================================================
// References Rendering
// =============================================================================

/**
 * Render references grouped by file.
 */
function renderReferences(refMatch: RegExpMatchArray, lines: string[], expanded: boolean, theme: Theme): string[] {
	const refCount = Number.parseInt(refMatch[1], 10);
	const icon =
		refCount > 0 ? theme.styledSymbol("tool.lsp", "accent") : theme.styledSymbol("status.warning", "warning");

	const locLines = lines.filter(l => /^\s*\S+:\d+:\d+/.test(l));

	// Group by file
	const byFile = new Map<string, Array<[string, string]>>();
	for (const loc of locLines) {
		const match = loc.trim().match(/^(.+):(\d+):(\d+)$/);
		if (match) {
			const [, file, line, col] = match;
			if (!byFile.has(file)) byFile.set(file, []);
			byFile.get(file)!.push([line, col]);
		}
	}

	const files = Array.from(byFile.keys());

	const renderGrouped = (maxFiles: number, maxLocsPerFile: number, showHint: boolean): string => {
		const expandHint = formatExpandHint(theme, undefined, showHint);
		let output = `${icon} ${theme.fg("dim", `${refCount} found`)}${expandHint}`;

		const filesToShow = files.slice(0, maxFiles);
		for (let fi = 0; fi < filesToShow.length; fi++) {
			const file = filesToShow[fi];
			const locs = byFile.get(file)!;
			const isLastFile = fi === filesToShow.length - 1 && files.length <= maxFiles;
			const fileBranch = isLastFile ? theme.tree.last : theme.tree.branch;
			const fileCont = isLastFile ? "   " : `${theme.tree.vertical}  `;

			const fileMeta = `${locs.length} reference${locs.length !== 1 ? "s" : ""}`;
			output += `\n ${theme.fg("dim", fileBranch)} ${theme.fg("accent", file)} ${theme.fg("dim", fileMeta)}`;

			if (maxLocsPerFile > 0) {
				const locsToShow = locs.slice(0, maxLocsPerFile);
				for (let li = 0; li < locsToShow.length; li++) {
					const [line, col] = locsToShow[li];
					const isLastLoc = li === locsToShow.length - 1 && locs.length <= maxLocsPerFile;
					const locBranch = isLastLoc ? theme.tree.last : theme.tree.branch;
					const locCont = isLastLoc ? "   " : `${theme.tree.vertical}  `;
					output += `\n ${theme.fg("dim", fileCont)}${theme.fg("dim", locBranch)} ${theme.fg(
						"muted",
						`line ${line}, col ${col}`,
					)}`;
					if (expanded) {
						const context = `at ${file}:${line}:${col}`;
						output += `\n ${theme.fg("dim", fileCont)}${theme.fg("dim", locCont)}${theme.fg(
							"muted",
							truncateToWidth(context, TRUNCATE_LENGTHS.LINE),
						)}`;
					}
				}
				if (locs.length > maxLocsPerFile) {
					output += `\n ${theme.fg("dim", fileCont)}${theme.fg("dim", theme.tree.last)} ${theme.fg(
						"muted",
						`… ${locs.length - maxLocsPerFile} more`,
					)}`;
				}
			}
		}

		if (files.length > maxFiles) {
			output += `\n ${theme.fg("dim", theme.tree.last)} ${theme.fg(
				"muted",
				formatMoreItems(files.length - maxFiles, "file"),
			)}`;
		}

		return output;
	};

	if (expanded) {
		return renderGrouped(files.length, 3, false).split("\n");
	}

	return renderGrouped(3, 1, true).split("\n");
}

// =============================================================================
// Symbols Rendering
// =============================================================================

/**
 * Render document symbols in a hierarchical tree.
 */
function renderSymbols(
	symbolsMatch: RegExpMatchArray,
	lines: string[],
	expanded: boolean,
	theme: Theme,
	wordCounts?: Map<number, number>,
): string[] {
	const fileName = symbolsMatch[1];
	const icon = theme.styledSymbol("status.info", "accent");

	interface SymbolInfo {
		name: string;
		line: string;
		indent: number;
		icon: string;
	}

	const symbolLines = lines.filter(l => l.includes("@") && l.includes("line"));
	const symbols: SymbolInfo[] = [];

	for (const line of symbolLines) {
		const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
		const symMatch = line.trim().match(/^(\S+)\s+(.+?)\s*@\s*line\s*(\d+)/);
		if (symMatch) {
			symbols.push({ icon: symMatch[1], name: symMatch[2], line: symMatch[3], indent });
		}
	}

	const isLastSibling = (i: number): boolean => {
		const myIndent = symbols[i].indent;
		for (let j = i + 1; j < symbols.length; j++) {
			const nextIndent = symbols[j].indent;
			if (nextIndent === myIndent) return false;
			if (nextIndent < myIndent) return true;
		}
		return true;
	};

	const getPrefix = (i: number): string => {
		const myIndent = symbols[i].indent;
		if (myIndent === 0) return " ";

		let prefix = " ";
		for (let level = 2; level <= myIndent; level += 2) {
			let ancestorIdx = -1;
			for (let j = i - 1; j >= 0; j--) {
				if (symbols[j].indent === level - 2) {
					ancestorIdx = j;
					break;
				}
			}
			if (ancestorIdx >= 0 && isLastSibling(ancestorIdx)) {
				prefix += "   ";
			} else {
				prefix += `${theme.tree.vertical}  `;
			}
		}
		return prefix;
	};

	const topLevelCount = symbols.filter(s => s.indent === 0).length;

	if (expanded) {
		let output = `${icon} ${theme.fg("dim", `in ${fileName}`)}`;

		for (let i = 0; i < symbols.length; i++) {
			const sym = symbols[i];
			const prefix = getPrefix(i);
			const isLast = isLastSibling(i);
			const branch = isLast ? theme.tree.last : theme.tree.branch;
			const detailPrefix = isLast ? "   " : `${theme.tree.vertical}  `;
			output += `\n${prefix}${theme.fg("dim", branch)} ${theme.fg("accent", sym.icon)} ${theme.fg("accent", sym.name)}`;
			const wc = wordCounts?.get(Number.parseInt(sym.line, 10));
			const wcSuffix =
				wc !== undefined
					? ` ${theme.fg("dim", theme.sep.dot)} ${theme.fg("muted", `${wc} word${wc === 1 ? "" : "s"}`)}`
					: "";
			output += `\n${prefix}${theme.fg("dim", detailPrefix)}${theme.fg("muted", `line ${sym.line}`)}${wcSuffix}`;
		}
		return output.split("\n");
	}

	// Collapsed: show first 3 top-level symbols
	const topLevel = symbols.filter(s => s.indent === 0).slice(0, 3);
	const hasMoreSymbols = symbols.length > topLevel.length;
	const expandHint = formatExpandHint(theme, expanded, hasMoreSymbols);
	let output = `${icon} ${theme.fg("dim", `in ${fileName}`)}${expandHint}`;
	for (let i = 0; i < topLevel.length; i++) {
		const sym = topLevel[i];
		const isLast = i === topLevel.length - 1 && topLevelCount <= 3;
		const branch = isLast ? theme.tree.last : theme.tree.branch;
		const wc = wordCounts?.get(Number.parseInt(sym.line, 10));
		const wcSuffix = wc !== undefined ? ` ${theme.fg("muted", `· ${wc}w`)}` : "";
		output += `\n ${theme.fg("dim", branch)} ${theme.fg("accent", sym.icon)} ${theme.fg("accent", sym.name)} ${theme.fg(
			"muted",
			`line ${sym.line}`,
		)}${wcSuffix}`;
	}
	if (topLevelCount > 3) {
		output += `\n ${theme.fg("dim", theme.tree.last)} ${theme.fg("muted", `… ${topLevelCount - 3} more`)}`;
	}

	return output.split("\n");
}

// =============================================================================
// Generic Rendering
// =============================================================================

/**
 * Generic fallback rendering for unknown result types.
 */
function renderGeneric(text: string, lines: string[], expanded: boolean, theme: Theme): string[] {
	const hasError = text.includes("Error:") || text.includes(theme.status.error);
	const hasSuccess = text.includes(theme.status.success) || text.includes("Applied");

	const icon =
		hasError && !hasSuccess
			? theme.styledSymbol("status.error", "error")
			: hasSuccess && !hasError
				? theme.styledSymbol("tool.lsp", "accent")
				: theme.styledSymbol("status.info", "accent");

	if (expanded) {
		let output = `${icon} ${theme.fg("dim", "Output")}`;
		for (let i = 0; i < lines.length; i++) {
			const isLast = i === lines.length - 1;
			const branch = isLast ? theme.tree.last : theme.tree.branch;
			output += `\n ${theme.fg("dim", branch)} ${truncateToWidth(replaceTabs(lines[i]), TRUNCATE_LENGTHS.CONTENT)}`;
		}
		return output.split("\n");
	}

	const firstLine = lines[0] || "No output";
	const expandHint = formatExpandHint(theme, expanded, lines.length > 1);
	let output = `${icon} ${theme.fg("dim", truncateToWidth(firstLine, TRUNCATE_LENGTHS.TITLE))}${expandHint}`;

	if (lines.length > 1) {
		const previewLines = lines.slice(1, 4);
		for (let i = 0; i < previewLines.length; i++) {
			const isLast = i === previewLines.length - 1 && lines.length <= 4;
			const branch = isLast ? theme.tree.last : theme.tree.branch;
			output += `\n ${theme.fg("dim", branch)} ${theme.fg(
				"dim",
				truncateToWidth(previewLines[i].trim(), TRUNCATE_LENGTHS.CONTENT),
			)}`;
		}
		if (lines.length > 4) {
			output += `\n ${theme.fg("dim", theme.tree.last)} ${theme.fg(
				"muted",
				formatMoreItems(lines.length - 4, "line"),
			)}`;
		}
	}

	return output.split("\n");
}

// =============================================================================
// Parsing Helpers
// =============================================================================

interface ParsedDiagnostic {
	file: string;
	line: string;
	col: string;
	severity: string;
	message: string;
}

interface RawDiagnostic {
	raw: string;
}

type DiagnosticItem = ParsedDiagnostic | RawDiagnostic;

function sanitizeDiagnosticDisplayText(text: string): string {
	return replaceTabs(text);
}

function parseDiagnosticLine(line: string): ParsedDiagnostic | null {
	const match = line.trim().match(/^(.*):(\d+):(\d+)\s+\[(\w+)\]\s*(.*)$/);
	if (!match) return null;
	const [, file, lineNum, colNum, severity, message] = match;
	return {
		file: sanitizeDiagnosticDisplayText(file),
		line: lineNum,
		col: colNum,
		severity: severity.toLowerCase(),
		message: sanitizeDiagnosticDisplayText(message),
	};
}

function severityToColor(severity: string): "error" | "warning" | "accent" | "dim" {
	switch (severity) {
		case "error":
			return "error";
		case "warning":
			return "warning";
		case "info":
			return "accent";
		default:
			return "dim";
	}
}

export const lspToolRenderer = {
	renderCall,
	renderResult,
	mergeCallAndResult: true,
	inline: true,
};

// =============================================================================
// Graph / tests_for / markdown formatters
// =============================================================================

/** Tagged union returned by the lsp graph dispatcher and consumed by {@link formatGraphResult}. */
export type LspGraphFormatInput =
	| { kind: "ok"; result: GraphResult }
	| { kind: "fall_through"; result: FallThroughResult }
	| { kind: "ambiguous"; candidates: GraphNode[] }
	| { kind: "missing"; reason: string };

function sanitizePathForOutput(value: string): string {
	return truncateToWidth(replaceTabs(value), TRUNCATE_LENGTHS.LINE);
}

function sanitizeLineForOutput(value: string, max: number = TRUNCATE_LENGTHS.LINE): string {
	return truncateToWidth(replaceTabs(value), max);
}

function formatWatcherLine(w: WatcherStatus): string {
	switch (w.kind) {
		case "managed":
			return `[watcher] managed pid=${w.pid}`;
		case "external":
			return `[watcher] external pid=${w.pid}`;
		case "disabled":
			return `[watcher] disabled (${replaceTabs(w.reason)})`;
		case "unavailable":
			return `[watcher] unavailable (${replaceTabs(w.reason)})`;
	}
}

function formatStalenessLine(s: Staleness): string {
	if (s.kind === "fresh") return "[staleness] fresh";
	if (s.kind === "unknown") return `[staleness] unknown (${replaceTabs(s.reason)})`;
	const total = s.changedFiles.length;
	const cap = 5;
	const shown = s.changedFiles.slice(0, cap).map(f => sanitizePathForOutput(f));
	const more = total > cap ? ` (and ${total - cap} more)` : "";
	const truncatedNote = s.truncated ? " [truncated]" : "";
	return `[staleness] uncommitted-edits in ${total} code file(s): ${shown.join(", ")}${more}${truncatedNote}`;
}

export function formatGraphResult(input: LspGraphFormatInput, _theme: Theme): string {
	if (input.kind === "fall_through") {
		const ft = input.result.fall_through;
		const lines: string[] = [];
		lines.push(`[graphify] fall-through: ${replaceTabs(ft.reason)}`);
		if (input.result.watcher) lines.push(formatWatcherLine(input.result.watcher));
		lines.push("install:");
		for (const r of ft.recipe) lines.push(`  ${replaceTabs(r)}`);
		lines.push(`alternative: ${replaceTabs(ft.alternative)}`);
		return lines.join("\n");
	}
	if (input.kind === "ambiguous") {
		const lines: string[] = [`[graphify] focal is ambiguous (${input.candidates.length} candidates):`];
		for (const c of input.candidates) {
			const file = sanitizePathForOutput(c.source_file);
			const lineNo = c.source_location || "L?";
			lines.push(`  ${file}:${lineNo}  ${sanitizeLineForOutput(c.label, TRUNCATE_LENGTHS.CONTENT)}`);
		}
		return lines.join("\n");
	}
	if (input.kind === "missing") {
		return `[graphify] focal not resolved: ${replaceTabs(input.reason)}`;
	}

	const r = input.result;
	const lines: string[] = [];
	const focalFile = sanitizePathForOutput(r.focal.file);
	const ageBit = r.graph_age ? `, age=${r.graph_age.minutes_old}m` : "";
	const exhaustBit = r.exhaustiveness.kind === "filtered" ? `  (filtered: ${replaceTabs(r.exhaustiveness.hint)})` : "";
	lines.push(
		`[graphify] focal: ${sanitizeLineForOutput(r.focal.label, TRUNCATE_LENGTHS.CONTENT)} @ ${focalFile}:${r.focal.line}  (depth=${r.depth}${ageBit})${exhaustBit}`,
	);
	if (r.provenance.watcher) lines.push(formatWatcherLine(r.provenance.watcher));
	if (r.staleness) lines.push(formatStalenessLine(r.staleness));

	const byHop = new Map<number, GraphResult["nodes"]>();
	for (const n of r.nodes) {
		const arr = byHop.get(n.hops) ?? [];
		arr.push(n);
		byHop.set(n.hops, arr);
	}
	const hopKeys = Array.from(byHop.keys()).sort((a, b) => a - b);
	if (hopKeys.length > 0) {
		lines.push(`nodes (${r.nodes.length}):`);
		for (const hop of hopKeys) {
			lines.push(`  hop ${hop}:`);
			for (const n of byHop.get(hop) ?? []) {
				lines.push(
					`    ${sanitizeLineForOutput(n.label, TRUNCATE_LENGTHS.CONTENT)}  ${sanitizePathForOutput(n.file)}:${n.line}`,
				);
			}
		}
	}

	if (r.edges.length > 0) {
		const byRel = new Map<string, GraphResult["edges"]>();
		for (const e of r.edges) {
			const arr = byRel.get(e.relation) ?? [];
			arr.push(e);
			byRel.set(e.relation, arr);
		}
		lines.push(`edges (${r.edges.length}):`);
		for (const [rel, arr] of byRel) {
			lines.push(`  ${replaceTabs(rel)}:`);
			for (const e of arr) {
				lines.push(`    ${replaceTabs(e.from)} → ${replaceTabs(e.to)}`);
			}
		}
	}

	if (r.hyperedges.length > 0) {
		lines.push(`hyperedges (${r.hyperedges.length}):`);
		for (const h of r.hyperedges) {
			lines.push(
				`  [${replaceTabs(h.relation)}] ${sanitizeLineForOutput(h.label, TRUNCATE_LENGTHS.CONTENT)}  (${h.nodes.length} nodes)`,
			);
		}
	}

	lines.push(`next_step: ${replaceTabs(r.next_step)}`);
	return lines.join("\n");
}

export function formatTestsForResult(result: TestsForResult, _theme: Theme): string {
	const lines: string[] = [];
	const decl = result.declarationLocation
		? `${sanitizePathForOutput(result.declarationLocation.file)}:${result.declarationLocation.line}`
		: "(declaration not resolved)";
	lines.push(`[tests_for] ${replaceTabs(result.symbolName)}  declared at ${decl}`);
	if (result.error) {
		lines.push(`  error: ${replaceTabs(result.error)}`);
	}
	if (result.tests.length === 0) {
		lines.push("  (no test callers found)");
		return lines.join("\n");
	}
	lines.push(`hits (${result.tests.length}):`);
	for (const hit of result.tests) {
		const block = hit.enclosingBlock
			? `${hit.enclosingBlock.kind} "${sanitizeLineForOutput(hit.enclosingBlock.name, TRUNCATE_LENGTHS.CONTENT)}" @L${hit.enclosingBlock.line}`
			: "(no enclosing block)";
		lines.push(`  ${sanitizePathForOutput(hit.file)}:${hit.callerLine}  in ${block}`);
	}
	return lines.join("\n");
}

export function formatFetchSectionResult(result: FetchSectionResult, _theme: Theme): string {
	const lines: string[] = [];
	const heading = sanitizeLineForOutput(result.heading.replace(/^#+\s*/, ""), TRUNCATE_LENGTHS.CONTENT);
	lines.push(`[fetch_section] ${heading} @L${result.headingLine}–${result.endLine}  (~${result.wordCount} words)`);
	const cap = Math.max(PREVIEW_LIMITS.EXPANDED_LINES * 16, 200);
	const bodyLines = result.body.split("\n");
	const shown = bodyLines.slice(0, cap);
	for (const ln of shown) {
		lines.push(sanitizeLineForOutput(ln));
	}
	if (bodyLines.length > cap) {
		lines.push(`... ${bodyLines.length - cap} more line(s) omitted`);
	}
	return lines.join("\n");
}

export function formatExtractCodeBlocksResult(blocks: CodeBlock[], lang: string | undefined, _theme: Theme): string {
	const filterLabel = lang ? `  (filter: lang=${replaceTabs(lang)})` : "";
	if (blocks.length === 0) {
		if (lang) return `[extract_code_blocks] (no ${replaceTabs(lang)} blocks found)`;
		return "[extract_code_blocks] (no fenced code blocks found)";
	}
	const lines: string[] = [`[extract_code_blocks]  ${blocks.length} block(s)${filterLabel}`];
	const perBlockCap = 40;
	for (const b of blocks) {
		const langLabel = b.lang ? replaceTabs(b.lang) : "(no lang)";
		lines.push(`─ ${langLabel}  L${b.startLine + 1}–${b.endLine + 1}`);
		const bodyLines = b.body.split("\n");
		const shown = bodyLines.slice(0, perBlockCap);
		for (const ln of shown) {
			lines.push(sanitizeLineForOutput(ln));
		}
		if (bodyLines.length > perBlockCap) {
			lines.push(`... ${bodyLines.length - perBlockCap} more line(s) omitted`);
		}
	}
	return lines.join("\n");
}

export function formatFrontmatterQueryResult(
	result: FrontmatterQueryResult,
	filters: { type?: string; name?: string; field?: string; path?: string },
	_theme: Theme,
): string {
	const filterParts: string[] = [];
	if (filters.path) filterParts.push(`path=${sanitizePathForOutput(filters.path)}`);
	if (filters.type !== undefined) filterParts.push(`type=${replaceTabs(filters.type)}`);
	if (filters.name !== undefined) filterParts.push(`name=${replaceTabs(filters.name)}`);
	if (filters.field !== undefined) filterParts.push(`field=${replaceTabs(filters.field)}`);
	const filterLabel = filterParts.length > 0 ? `  (filter: ${filterParts.join(", ")})` : "";

	if (result.matches.length === 0) {
		return `[frontmatter_query] (no frontmatter matches)${filterLabel}`;
	}

	const lines: string[] = [`[frontmatter_query] ${result.matches.length} match(es)${filterLabel}`];
	for (const m of result.matches) {
		const filePath = sanitizePathForOutput(shortenPath(m.file));
		const nameBit = `name=${sanitizeLineForOutput(m.name, TRUNCATE_LENGTHS.CONTENT)}`;
		const typeBit = `type=${m.type === null ? "(none)" : sanitizeLineForOutput(m.type, TRUNCATE_LENGTHS.CONTENT)}`;
		const descBit =
			m.description !== null
				? `  description=${sanitizeLineForOutput(m.description, TRUNCATE_LENGTHS.CONTENT)}`
				: "";
		lines.push(`  ${filePath}  ${nameBit}  ${typeBit}${descBit}`);
	}
	if (result.truncated) {
		lines.push(`(scanned ${result.scanned} files; result list truncated; widen filters or refine path to narrow)`);
	}
	return lines.join("\n");
}

// =============================================================================
// A9 formatters: how_used, changed_symbols, augmented references
// =============================================================================

function formatPathRel(file: string, cwd: string): string {
	const rel = file.startsWith(cwd) ? file.slice(cwd.length).replace(/^\/+/, "") : file;
	return sanitizePathForOutput(rel || file);
}

export function formatHowUsedResult(result: HowUsedResult, cwd: string): string {
	const lines: string[] = [];
	lines.push(`how_used \`${replaceTabs(result.symbolName)}\``);
	if (result.error) {
		lines.push(`  error: ${replaceTabs(result.error)}`);
	}
	if (result.definition) {
		const defLoc = `${formatPathRel(result.definition.file, cwd)}:${result.definition.line}:${result.definition.character}`;
		const sig = result.definition.signature
			? `  ${sanitizeLineForOutput(result.definition.signature, TRUNCATE_LENGTHS.CONTENT)}`
			: "";
		lines.push(`def: ${defLoc}${sig}`);
	} else {
		lines.push("def: (unavailable)");
	}
	const fileWord = (n: number): string => `${n} file${n === 1 ? "" : "s"}`;
	if (result.totalHits === 0) {
		lines.push(`hits: 0 across ${fileWord(0)}`);
		return lines.join("\n");
	}
	const sites = result.sites;
	const exhaustive = result.hidden === 0;
	const header = exhaustive
		? `hits: ${result.totalHits} across ${fileWord(result.uniqueFiles)} (exhaustive — all sites shown)`
		: `hits: ${result.totalHits} across ${fileWord(result.uniqueFiles)} (showing ${sites.length} representative; ${result.hidden} more not displayed)`;
	lines.push(header);
	for (const site of sites) {
		lines.push("");
		const loc = `${formatPathRel(site.file, cwd)}:${site.line}:${site.character}`;
		lines.push(`  ${loc}  ${sanitizeLineForOutput(site.hit.trim(), TRUNCATE_LENGTHS.CONTENT)}`);
		for (const ctxLine of site.context) {
			lines.push(`    ${sanitizeLineForOutput(ctxLine, TRUNCATE_LENGTHS.LINE)}`);
		}
	}
	return lines.join("\n");
}

export function formatChangedSymbolsResult(result: ChangedSymbolsResult): string {
	if (result.error) {
		return `changed_symbols vs \`${replaceTabs(result.base)}\` — ${replaceTabs(result.error)}`;
	}
	const lines: string[] = [];
	const fileCount = new Set(result.symbols.map(s => s.file)).size;
	const symN = result.symbols.length;
	lines.push(
		`changed_symbols vs \`${replaceTabs(result.base)}\` — ${symN} symbol${symN === 1 ? "" : "s"} / ${fileCount} file${fileCount === 1 ? "" : "s"} (scanned ${result.scannedFiles} TS file${result.scannedFiles === 1 ? "" : "s"})`,
	);
	if (symN === 0) {
		lines.push("  no TS / TSX symbol bodies changed");
	} else {
		let lastFile = "";
		for (const sym of result.symbols) {
			if (sym.file !== lastFile) {
				lines.push("");
				lines.push(`${sanitizePathForOutput(sym.file)}:`);
				lastFile = sym.file;
			}
			lines.push(`  ${sanitizePathForOutput(sym.file)}:${sym.line}  [${sym.kind}]  ${replaceTabs(sym.name)}`);
			if (sym.callers.length === 0) {
				lines.push("    callers: none");
			} else {
				lines.push(`    callers: ${sym.callers.length} site${sym.callers.length === 1 ? "" : "s"}`);
				for (const ref of sym.callers) {
					lines.push(`      ${sanitizePathForOutput(ref.file)}:${ref.line}`);
				}
			}
		}
	}
	if (result.outOfScopeFiles.length > 0) {
		lines.push("");
		const head = result.outOfScopeFiles
			.slice(0, 10)
			.map(f => sanitizePathForOutput(f))
			.join(", ");
		const more = result.outOfScopeFiles.length > 10 ? "…" : "";
		lines.push(`  changed files outside TS scope (${result.outOfScopeFiles.length}): ${head}${more}`);
	}
	return lines.join("\n");
}

export function formatAugmentedReferences(
	references: readonly Location[],
	cwd: string,
	enriched: ReferenceWithContext[] | null,
	classified: ClassifiedReference[] | null,
): string {
	const lines: string[] = [];
	lines.push(`Found ${references.length} reference(s):`);
	for (let i = 0; i < references.length; i++) {
		const ref = references[i];
		if (!ref) continue;
		const ctx = enriched?.[i];
		const cls = classified?.[i];
		const file = ctx?.file ?? ref.uri;
		const loc = `${formatPathRel(file, cwd)}:${ref.range.start.line + 1}:${ref.range.start.character + 1}`;
		const kindTag = cls ? `  [${cls.kind}]` : "";
		lines.push(`  ${loc}${kindTag}`);
		if (ctx && ctx.context.length > 0) {
			if (ctx.isMarkdown) {
				const prose = ctx.context
					.map(c => c.text.trim())
					.filter(Boolean)
					.join(" | ");
				if (prose) lines.push(`    └─ ${sanitizeLineForOutput(prose, TRUNCATE_LENGTHS.LINE)}`);
			} else {
				for (const c of ctx.context) {
					const marker = c.isHit ? ">" : " ";
					lines.push(`    ${marker} ${c.line}  ${sanitizeLineForOutput(c.text, TRUNCATE_LENGTHS.LINE)}`);
				}
			}
		}
	}
	return lines.join("\n");
}

// =============================================================================
// Wave 4 formatters: call_sites_with_arg, sepolicy_analyze, find_class,
// find_service, find_module, build_deps, compdb-gap fall-through.
// =============================================================================

function shortenAndSanitize(file: string): string {
	return replaceTabs(shortenPath(file));
}

export function formatCallSitesWithArgResult(result: CallSitesWithArgResult, _theme: Theme): string {
	const lines: string[] = [];
	const headerParts: string[] = [`[call_sites_with_arg] ${replaceTabs(result.symbolName)} arg=${result.argIndex}`];
	if (result.declarationLocation) {
		headerParts.push(
			`(declared at ${shortenAndSanitize(result.declarationLocation.file)}:${result.declarationLocation.line})`,
		);
	}
	if (result.filtered) {
		headerParts.push("(filtered)");
	}
	lines.push(headerParts.join(" "));

	if (result.error) {
		lines.push(`  error: ${replaceTabs(result.error)}`);
		lines.push("  hint: try `lsp references` for an LSP-only caller list when the TS program cannot be loaded.");
		return lines.join("\n");
	}

	if (result.hits.length === 0) {
		lines.push(`  no matching call sites (scanned ${result.totalCalls} call(s) total)`);
		return lines.join("\n");
	}

	lines.push(`  ${result.hits.length} hit(s) of ${result.totalCalls} total call(s):`);
	for (const hit of result.hits) {
		const loc = `${shortenAndSanitize(hit.file)}:${hit.line}`;
		const argText = sanitizeLineForOutput(hit.argText, TRUNCATE_LENGTHS.CONTENT);
		const valueTag = hit.value !== null ? ` =${replaceTabs(hit.value)}` : "";
		lines.push(`    ${loc}  [${hit.kind}] ${argText}${valueTag}`);
	}
	return lines.join("\n");
}

export function formatSepolicyNotFoundHint(cwd: string): string {
	return [
		"[sepolicy_analyze] no sepolicy roots discovered.",
		`  cwd: ${shortenAndSanitize(cwd)}`,
		"  hint: run from an AOSP checkout root (containing system/sepolicy/ or device/<vendor>/<product>/sepolicy)",
		"        or set OMP_SEPOLICY_ROOT to override the discovery root.",
	].join("\n");
}

function formatPermissions(perms: string[]): string {
	if (perms.length === 0) return "{}";
	if (perms.length === 1) return perms[0]!;
	return `{ ${perms.join(" ")} }`;
}

function formatDenialAnalysis(analysis: DenialAnalysis): string[] {
	const lines: string[] = [];
	const d = analysis.denial;
	const perms = formatPermissions(d.permissions);
	lines.push(`[denial] ${replaceTabs(d.scontext)} → ${replaceTabs(d.tcontext)}:${replaceTabs(d.tclass)} ${perms}`);

	const da = analysis.directAllow;
	const daRule = sanitizeLineForOutput(da.rule, TRUNCATE_LENGTHS.CONTENT);
	lines.push(
		`  directAllow: ${daRule}  [source=${da.source} confidence=${da.confidence}${da.partial ? " partial" : ""}]`,
	);

	if (analysis.likelyMacro) {
		const m = analysis.likelyMacro;
		const where = m.macroFile ? `${shortenAndSanitize(m.macroFile)}:${m.macroLine}` : `line ${m.macroLine}`;
		lines.push(`  likelyMacro: ${replaceTabs(m.macroName)} (${where})`);
		lines.push(`    suggestion: ${sanitizeLineForOutput(m.suggestion, TRUNCATE_LENGTHS.CONTENT)}`);
		lines.push(`    [source=${m.source} confidence=${m.confidence}${m.partial ? " partial" : ""}]`);
	}
	if (analysis.possibleMislabel) {
		const ml = analysis.possibleMislabel;
		const fc = ml.fileContextEntry
			? ` (file_contexts: ${shortenAndSanitize(ml.fileContextEntry.file)}:${ml.fileContextEntry.line})`
			: "";
		lines.push(
			`  possibleMislabel: ${replaceTabs(ml.path)} expected=${replaceTabs(ml.expectedType)} got=${replaceTabs(ml.denialTcontextType)}${fc}`,
		);
		lines.push(`    [source=${ml.source} confidence=${ml.confidence}${ml.partial ? " partial" : ""}]`);
	}
	if (analysis.trebleRisk) {
		const t = analysis.trebleRisk;
		lines.push(
			`  trebleRisk: ${t.scontextPartition} → ${t.tcontextPartition}  ${replaceTabs(t.reason)}  [source=${t.source} confidence=${t.confidence}]`,
		);
	}
	const sr = analysis.similarRules;
	lines.push(`  similarRules: ${sr.hits.length} hit(s)  [source=${sr.source} confidence=${sr.confidence}]`);
	for (const hit of sr.hits) {
		const tk = Array.isArray(hit.rule.tclass) ? hit.rule.tclass.join(",") : hit.rule.tclass;
		const rp =
			hit.rule.permissions.kind === "list"
				? formatPermissions(hit.rule.permissions.permissions)
				: hit.rule.permissions.kind === "all"
					? "*"
					: `~${formatPermissions(hit.rule.permissions.permissions)}`;
		lines.push(
			`    ${shortenAndSanitize(hit.rule.file)}:${hit.rule.line}  allow ${replaceTabs(hit.rule.scontext)} ${replaceTabs(hit.rule.tcontext)}:${replaceTabs(tk)} ${rp};`,
		);
	}
	if (analysis.neverallowConflict) {
		const nc = analysis.neverallowConflict;
		lines.push(
			`  neverallowConflict: ${nc.conflicts.length} hit(s)  [source=${nc.source} confidence=${nc.confidence}]`,
		);
		lines.push(`    note: ${replaceTabs(nc.note)}`);
		for (const r of nc.conflicts) {
			lines.push(`    ${shortenAndSanitize(r.file)}:${r.line}`);
		}
	}
	return lines;
}

export function formatSepolicyAnalyses(
	analyses: DenialAnalysis[],
	diagnostics: DenialParseDiagnostic[],
	_theme: Theme,
): string {
	const lines: string[] = [];
	if (analyses.length === 0 && diagnostics.length === 0) {
		return "[sepolicy_analyze] no avc denials parsed from input.";
	}
	lines.push(`[sepolicy_analyze] ${analyses.length} denial(s) analyzed`);
	for (const a of analyses) {
		lines.push("");
		lines.push(...formatDenialAnalysis(a));
	}
	if (diagnostics.length > 0) {
		lines.push("");
		lines.push(`parse diagnostics (${diagnostics.length}):`);
		for (const d of diagnostics) {
			lines.push(`  [${d.severity}] line ${d.line}: ${replaceTabs(d.message)}`);
		}
	}
	return lines.join("\n");
}

export function formatClassLookup(name: string, result: ClassLookupResult, _theme: Theme): string {
	const lines: string[] = [];
	if (result.kind === "notFound") {
		lines.push(`[find_class] ${replaceTabs(name)} — not found`);
		return lines.join("\n");
	}
	const entries = result.kind === "unique" ? [result.entry] : result.entries;
	const hdr =
		result.kind === "unique"
			? `[find_class] ${replaceTabs(name)} — unique match`
			: result.kind === "multipleRoots"
				? `[find_class] ${replaceTabs(name)} — ${entries.length} match(es) across roots`
				: `[find_class] ${replaceTabs(name)} — ambiguous short name (${entries.length} candidate(s))`;
	lines.push(hdr);
	for (const e of entries) {
		const loc = `${shortenAndSanitize(e.file)}:${e.line}:${e.col}`;
		lines.push(`  ${loc}  [${e.kind}] ${replaceTabs(e.fqn)}  (root: ${replaceTabs(e.rootLabel)})`);
	}
	return lines.join("\n");
}

export function formatServiceInfo(info: ServiceInfo, _theme: Theme): string {
	const lines: string[] = [];
	lines.push(`[find_service] ${replaceTabs(info.name)}`);
	if (info.definitions.length === 0) {
		lines.push("  definitions: none");
	} else {
		lines.push(`  definitions (${info.definitions.length}):`);
		for (const d of info.definitions) {
			lines.push(`    ${shortenAndSanitize(d.file)}:${d.line}  ${replaceTabs(d.binary)}`);
		}
	}
	if (info.hals.length > 0) {
		lines.push(`  hal declarations (${info.hals.length}):`);
		for (const h of info.hals) {
			const ver = h.version ? `@${h.version}` : "";
			lines.push(`    ${shortenAndSanitize(h.file)}:${h.line}  [${h.format}] ${replaceTabs(h.name)}${ver}`);
		}
	}
	if (info.registrations.length > 0) {
		lines.push(`  registrations (${info.registrations.length}):`);
		for (const r of info.registrations) {
			const nameTag = r.name
				? `name=${replaceTabs(r.name)}`
				: `expr=${sanitizeLineForOutput(r.expression, TRUNCATE_LENGTHS.CONTENT)}`;
			const bp = r.bpModule ? `  (bp: ${replaceTabs(r.bpModule.name)})` : "";
			lines.push(`    ${shortenAndSanitize(r.file)}:${r.line}:${r.col}  [${r.kind}] ${nameTag}${bp}`);
		}
	}
	if (info.notes.length > 0) {
		lines.push("  notes:");
		for (const n of info.notes) {
			lines.push(`    - ${replaceTabs(n)}`);
		}
	}
	return lines.join("\n");
}

export function formatFindModuleResult(name: string, index: ModuleIndex, _theme: Theme): string {
	const lines: string[] = [];
	const dups = index.duplicates.get(name);
	const first = index.byName.get(name);
	if (!first) {
		lines.push(`[find_module] ${replaceTabs(name)} — not found`);
		return lines.join("\n");
	}
	const entries = dups && dups.length > 0 ? dups : [first];
	lines.push(`[find_module] ${replaceTabs(name)} — ${entries.length} declaration(s)`);
	for (const e of entries) {
		lines.push(
			`  ${shortenAndSanitize(e.file)}:${e.line}:${e.col}  [${e.source}/${replaceTabs(e.type)}]  ${replaceTabs(e.name)}`,
		);
	}
	return lines.join("\n");
}

/** A reverse-dep edge with depth + edge-kind, computed by the dispatcher's BFS. */
export interface BuildDepsEdge {
	consumer: ModuleEntry;
	via: ModuleEntry;
	edgeKind: string;
	depth: number;
}

export function formatBuildDeps(
	name: string,
	depth: number,
	edges: BuildDepsEdge[],
	graph: BuildGraph,
	_theme: Theme,
): string {
	const lines: string[] = [];
	const root = graph.byName.get(name);
	if (!root) {
		lines.push(`[build_deps] ${replaceTabs(name)} — module not found in build graph`);
		return lines.join("\n");
	}
	lines.push(`[build_deps] ${replaceTabs(name)} (depth=${depth})`);
	lines.push(
		`  ${shortenAndSanitize(root.module.file)}:${root.module.line}  [${root.module.source}/${replaceTabs(root.module.type)}]`,
	);
	if (edges.length === 0) {
		lines.push("  reverse deps: none");
		return lines.join("\n");
	}
	lines.push(`  reverse deps (${edges.length}):`);
	for (const e of edges) {
		const indent = "  ".repeat(e.depth);
		lines.push(
			`  ${indent}[${replaceTabs(e.edgeKind)}] ${replaceTabs(e.consumer.name)}  ${shortenAndSanitize(e.consumer.file)}:${e.consumer.line}  (via ${replaceTabs(e.via.name)})`,
		);
	}
	return lines.join("\n");
}

export function formatCompdbGapHint(status: CompdbStatus): string {
	if (status.status === "ok") return "";
	return `\n\n[compdb-gap] AOSP tree may not have been built for this file. Rebuild via:\n  $ ${status.recipe}\n`;
}

// =============================================================================
// Wave 5 formatters: build_graph (multi-kind subgraph) + Gradle compdb-gap
// =============================================================================

/** A node in the multi-kind subgraph emitted by `lsp build_graph`. */
export interface BuildGraphNode {
	name: string;
	module: ModuleEntry | null;
	depth: number;
}

/** A typed edge between two nodes in the multi-kind subgraph. */
export interface BuildGraphEdge {
	from: string;
	to: string;
	kind: string;
	depth: number;
}

/** Maven cross-cut info attached to a build-graph node. */
export interface BuildGraphMavenInfo {
	name: string;
	produced: MavenCoord | null;
	declared: DeclaredDependency[];
}

/** Output of the BFS walk consumed by {@link formatBuildGraphResult}. */
export interface MultiKindSubgraph {
	root: ModuleEntry | null;
	nodes: BuildGraphNode[];
	edges: BuildGraphEdge[];
	truncated: boolean;
	maven: BuildGraphMavenInfo[];
	source: GradleSourceResolution[];
	kinds: readonly string[];
}

function formatMavenCoord(c: MavenCoord): string {
	const ver = c.version ?? "?";
	return `${c.group}:${c.artifact}:${ver}`;
}

export function formatBuildGraphResult(name: string, sub: MultiKindSubgraph, _theme: Theme): string {
	const lines: string[] = [];
	if (!sub.root) {
		lines.push(`[build_graph] ${replaceTabs(name)} — module not found in build graph`);
		return lines.join("\n");
	}
	const kindList = sub.kinds.join(",");
	lines.push(`[build_graph] ${replaceTabs(name)} (depth=${maxDepth(sub.edges)}, kinds=${kindList})`);
	lines.push(
		`  ${shortenAndSanitize(sub.root.file)}:${sub.root.line}  [${sub.root.source}/${replaceTabs(sub.root.type)}]`,
	);

	const childrenByParent = new Map<string, BuildGraphEdge[]>();
	for (const e of sub.edges) {
		const list = childrenByParent.get(e.from);
		if (list) list.push(e);
		else childrenByParent.set(e.from, [e]);
	}

	if (sub.edges.length === 0) {
		lines.push("  forward deps: none");
	} else {
		lines.push(`  forward deps (${sub.edges.length}):`);
		const seen = new Set<string>();
		const walk = (parent: string, indentLevel: number): void => {
			const children = childrenByParent.get(parent) ?? [];
			for (const e of children) {
				const key = `${e.from}->${e.to}#${e.kind}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const indent = "  ".repeat(indentLevel);
				lines.push(`  ${indent}[${replaceTabs(e.kind)}] ${replaceTabs(e.to)}  (via ${replaceTabs(e.from)})`);
				walk(e.to, indentLevel + 1);
			}
		};
		walk(name, 1);
	}

	if (sub.maven.length > 0) {
		lines.push("  [maven]:");
		for (const m of sub.maven) {
			if (m.produced) {
				lines.push(`    ${replaceTabs(m.name)} → ${replaceTabs(formatMavenCoord(m.produced))}`);
			}
			for (const d of m.declared) {
				lines.push(
					`    ${replaceTabs(m.name)} declares ${replaceTabs(formatMavenCoord(d.coord))}  [${replaceTabs(d.configuration)}]  ${shortenAndSanitize(d.file)}:${d.line}`,
				);
			}
		}
	}

	if (sub.source.length > 0) {
		lines.push("  [source]:");
		for (const r of sub.source) {
			const modName = r.module ? r.module.name || "<root>" : "(no gradle module)";
			const projectDir = r.module ? shortenAndSanitize(r.module.projectDir) : "";
			const head = `    ${shortenAndSanitize(r.sourcePath)} → ${replaceTabs(modName)}${projectDir ? `  (${projectDir})` : ""}`;
			lines.push(head);
			for (const c of r.bpConsumers) {
				lines.push(`      ↳ bp consumer: ${replaceTabs(c)}`);
			}
		}
	}

	if (sub.truncated) {
		lines.push("  … (depth cap reached; result truncated)");
	}

	return lines.join("\n");
}

function maxDepth(edges: readonly BuildGraphEdge[]): number {
	let m = 0;
	for (const e of edges) if (e.depth > m) m = e.depth;
	return m;
}

/**
 * Default Gradle rebuild recipe template. The `{module}` placeholder is the
 * Gradle path (e.g. `:app`). Future work may make this user-configurable.
 */
export const GRADLE_REBUILD_RECIPE_TEMPLATE = "./gradlew {module}:assembleRelease";

export function formatGradleRebuildRecipe(moduleName: string): string {
	return GRADLE_REBUILD_RECIPE_TEMPLATE.replace("{module}", moduleName);
}

export function formatGradleCompdbGapHint(moduleName: string): string {
	const safeName = replaceTabs(moduleName);
	return `\n\n[compdb-gap] this .cpp/.h is built by Gradle module \`${safeName}\`. Refresh compile_commands via:\n  $ ${formatGradleRebuildRecipe(moduleName)}\n`;
}

// =============================================================================
// A4 Structured Result Renderers
// =============================================================================

type StructuredRenderCtx = Parameters<typeof renderResult>[0];

/**
 * Render a structured `lsp inspect` result for the TUI.
 * The model receives the raw JSON; this produces the human-readable form.
 */
function renderInspectResult(
	data: InspectResult,
	_result: StructuredRenderCtx,
	options: RenderResultOptions,
	theme: Theme,
	_args?: LspParams,
): Component {
	const outputBlock = new CachedOutputBlock();
	return {
		render(width: number): readonly string[] {
			const { expanded, spinnerFrame } = options;
			const icon = formatStatusIcon(options.isPartial ? "running" : "success", theme, spinnerFrame);
			const header = `${icon} LSP inspect`;

			const bodyLines: string[] = [];

			// Name + definition
			bodyLines.push(theme.fg("toolTitle", replaceTabs(data.name)));
			if (data.definition) {
				const loc = data.definition;
				const locStr = `${shortenPath(loc.file)}:${loc.range.start[0]}:${loc.range.start[1]}`;
				bodyLines.push(theme.fg("dim", `  def   ${locStr}  [${replaceTabs(loc.language)}]`));
			}

			if (data.hover && expanded) {
				bodyLines.push(
					theme.fg(
						"dim",
						`  sig   ${truncateToWidth(replaceTabs(data.hover.signature), TRUNCATE_LENGTHS.CONTENT)}`,
					),
				);
				if (data.hover.documentation) {
					bodyLines.push(
						theme.fg(
							"muted",
							truncateToWidth(
								replaceTabs(data.hover.documentation.split("\n")[0] ?? ""),
								TRUNCATE_LENGTHS.CONTENT,
							),
						),
					);
				}
			}

			if (data.overloads) {
				const signatures =
					data.overloads.signatures.length > 0
						? `: ${data.overloads.signatures.map(signature => replaceTabs(signature)).join("; ")}`
						: "";
				bodyLines.push(
					theme.fg(
						"dim",
						truncateToWidth(
							`  over  ${data.overloads.count} declaration(s)${signatures}`,
							TRUNCATE_LENGTHS.CONTENT,
						),
					),
				);
			}

			if (data.hierarchy) {
				const hierarchyParts: string[] = [];
				if (data.hierarchy.supertypes.length > 0) {
					hierarchyParts.push(`super: ${data.hierarchy.supertypes.map(name => replaceTabs(name)).join(", ")}`);
				}
				if (data.hierarchy.subtypes.length > 0) {
					hierarchyParts.push(`sub: ${data.hierarchy.subtypes.map(name => replaceTabs(name)).join(", ")}`);
				}
				bodyLines.push(
					theme.fg("dim", truncateToWidth(`  hier  ${hierarchyParts.join(" | ")}`, TRUNCATE_LENGTHS.CONTENT)),
				);
			}

			if (data.type) {
				const loc = data.type;
				bodyLines.push(theme.fg("dim", `  type  ${shortenPath(loc.file)}:${loc.range.start[0]}`));
			}

			// Implementations
			if (data.implementations.length > 0) {
				bodyLines.push(theme.fg("dim", `  impl  ${data.implementations.length} location(s)`));
				if (expanded) {
					for (const impl of data.implementations) {
						bodyLines.push(theme.fg("muted", `         ${shortenPath(impl.file)}:${impl.range.start[0]}`));
					}
				}
			}

			// Reference count
			bodyLines.push(theme.fg("dim", `  refs  ${data.reference_count}`));

			// JNI bridge
			if (data.jni) {
				bodyLines.push(theme.fg("dim", `  jni   ${replaceTabs(data.jni.mangled_name)}`));
				if (expanded && data.jni.cpp_locations.length > 0) {
					for (const loc of data.jni.cpp_locations) {
						bodyLines.push(theme.fg("muted", `         ${shortenPath(loc.file)}:${loc.range.start[0]}`));
					}
				}
			}

			// Timed-out sub-queries
			if (data.timed_out_sub_queries.length > 0) {
				bodyLines.push(theme.fg("muted", `  ⚠ partial: ${data.timed_out_sub_queries.join(", ")} timed out`));
			}

			// Next step hint
			if (data.next_step && expanded) {
				bodyLines.push(theme.fg("dim", `  next  ${replaceTabs(data.next_step)}`));
			}

			return outputBlock.render(
				{
					header,
					state: data.timed_out_sub_queries.length > 0 ? "warning" : "success",
					sections: [{ label: theme.fg("toolTitle", "inspect"), lines: bodyLines }],
					width,
					applyBg: false,
				},
				theme,
			);
		},
		invalidate() {
			outputBlock.invalidate();
		},
	};
}

/**
 * Render a structured `lsp call_hierarchy` result for the TUI.
 */
function renderCallHierarchyResult(
	data: CallHierarchyResult,
	_result: StructuredRenderCtx,
	options: RenderResultOptions,
	theme: Theme,
	_args?: LspParams,
): Component {
	const outputBlock = new CachedOutputBlock();
	return {
		render(width: number): readonly string[] {
			const { expanded, spinnerFrame } = options;
			const icon = formatStatusIcon(options.isPartial ? "running" : "success", theme, spinnerFrame);
			const header = `${icon} LSP call_hierarchy`;

			const bodyLines: string[] = [];
			bodyLines.push(
				theme.fg("toolTitle", `${replaceTabs(data.symbol)}  depth=${data.depth}  sites=${data.total_sites}`),
			);
			bodyLines.push(theme.fg("dim", `  engine: ${data.engine}`));

			if (data.callers.length === 0) {
				bodyLines.push(theme.fg("muted", "  no callers found"));
			} else if (expanded) {
				renderCallHierarchyNodes(data.callers, 0, bodyLines, theme);
			} else {
				const relation = data.direction === "in" ? "caller" : "callee";
				bodyLines.push(theme.fg("dim", `  ${data.callers.length} ${relation}(s) at depth 1`));
			}

			// Exhaustiveness
			const ex = data.exhaustiveness;
			if (ex && ex.kind === "filtered") {
				bodyLines.push(theme.fg("muted", `  (filtered to ${ex.shown} of ${ex.total})`));
			} else if (ex && ex.kind === "partial") {
				bodyLines.push(theme.fg("muted", `  (partial — ${replaceTabs(ex.reason)})`));
			}

			return outputBlock.render(
				{
					header,
					state: ex?.kind === "partial" ? "warning" : "success",
					sections: [{ label: theme.fg("toolTitle", "call_hierarchy"), lines: bodyLines }],
					width,
					applyBg: false,
				},
				theme,
			);
		},
		invalidate() {
			outputBlock.invalidate();
		},
	};
}

function renderCallHierarchyNodes(nodes: CallHierarchyNode[], indent: number, lines: string[], theme: Theme): void {
	const pad = "  ".repeat(indent + 1);
	for (const node of nodes) {
		lines.push(theme.fg("dim", `${pad}${shortenPath(node.file)}:${node.line}`));
		if (node.callers.length > 0) {
			renderCallHierarchyNodes(node.callers, indent + 1, lines, theme);
		}
	}
}
