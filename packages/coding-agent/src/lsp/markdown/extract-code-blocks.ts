/**
 * extract_code_blocks — pull fenced code blocks out of a markdown file,
 * optionally filtered by language tag.
 *
 * Pure file I/O — no LSP, no process. Useful when only the code matters
 * (e.g. every `bash` block from a runbook) and prose around it is noise.
 */

import { isEnoent } from "@oh-my-pi/pi-utils";
import { type CodeBlock, extractFencedBlocks } from "./parse";

export type { CodeBlock };

/**
 * Read `file` and return its fenced code blocks.
 *
 * @param file absolute path to a markdown file
 * @param lang optional language tag to filter by (case-insensitive). When
 *             omitted, all blocks are returned, including untagged ones.
 * @throws when the file cannot be read.
 */
export async function extractCodeBlocks(file: string, lang?: string): Promise<CodeBlock[]> {
	let content: string;
	try {
		content = await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) {
			throw new Error(`extract_code_blocks: cannot read file: ${file}`);
		}
		throw err;
	}

	return extractFencedBlocks(content, lang);
}
