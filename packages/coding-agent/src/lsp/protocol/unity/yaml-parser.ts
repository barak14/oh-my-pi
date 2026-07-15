import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import type {
	UnityAssetKind,
	UnityComponentDocument,
	UnityIndexDiagnostic,
	UnityPersistentCall,
	UnityYamlParseResult,
} from "./types";

const MONO_BEHAVIOUR_HEADER = /^---\s+!u!114\s+&(-?\d+)/;
const DOCUMENT_HEADER = /^---\s+!u!(\d+)\s+&(-?\d+)/;
const TOP_LEVEL_KEY = /^ {2}([A-Za-z_][A-Za-z0-9_]*):/;
const SCRIPT_REFERENCE = /\bm_Script:\s*\{[^}]*\bguid:\s*([A-Za-z0-9]+)\b[^}]*\}/;
const PERSISTENT_CALLS_KEY = /^(\s*)(?:m_PersistentCalls|persistentCalls):\s*$/;
const CALLS_KEY = /^(\s*)m_Calls:\s*$/;
const CALL_ITEM = /^(\s*)-\s*(.*)$/;
const TARGET_KEY = /^(\s*)(?:-\s*)?m_Target:\s*(.*)$/;
const METHOD_KEY = /^\s*(?:-\s*)?m_MethodName:\s*(.*)$/;
const ASSEMBLY_TYPE_KEY = /^\s*(?:-\s*)?m_TargetAssemblyTypeName:\s*(.*)$/;
const FILE_ID = /\bfileID:\s*(-?\d+)/;

const BUILT_IN_FIELDS: Readonly<Record<string, true>> = {
	m_ObjectHideFlags: true,
	m_CorrespondingSourceObject: true,
	m_PrefabInstance: true,
	m_PrefabAsset: true,
	m_GameObject: true,
	m_Enabled: true,
	m_EditorHideFlags: true,
	m_Script: true,
	m_Name: true,
	m_EditorClassIdentifier: true,
};

interface PendingCall {
	methodName?: string;
	targetFileId?: string;
	targetAssemblyTypeName?: string;
	line?: number;
	itemIndent: number;
	targetIndent?: number;
}

function indentation(line: string): number {
	let count = 0;
	while (count < line.length && line.charCodeAt(count) === 32) count++;
	return count;
}

function scalar(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1);
	}
	return trimmed;
}

class UnityYamlParser {
	#file: string;
	#kind: UnityAssetKind;
	#components: UnityComponentDocument[] = [];
	#diagnostics: UnityIndexDiagnostic[] = [];
	#current: UnityComponentDocument | null = null;
	#pendingCall: PendingCall | null = null;
	#persistentIndent: number | null = null;
	#callsIndent: number | null = null;
	#sawFirstLine = false;
	#validHeader = false;

	constructor(file: string) {
		this.#file = file;
		this.#kind = path.extname(file).toLowerCase() === ".prefab" ? "prefab" : "scene";
	}

	push(rawLine: string, lineNumber: number): void {
		const line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, "") : rawLine;
		if (!this.#sawFirstLine) {
			this.#sawFirstLine = true;
			this.#validHeader = line.startsWith("%YAML");
			if (!this.#validHeader) return;
		}
		if (!this.#validHeader) return;

		const document = line.match(DOCUMENT_HEADER);
		if (document) {
			this.#finishComponent();
			const mono = line.match(MONO_BEHAVIOUR_HEADER);
			if (mono?.[1]) {
				this.#current = {
					file: this.#file,
					kind: this.#kind,
					fileId: mono[1],
					line: lineNumber,
					serializedFields: [],
					persistentCalls: [],
				};
			}
			return;
		}
		if (!this.#current) return;

		const indent = indentation(line);
		if (this.#persistentIndent !== null && line.trim().length > 0 && indent <= this.#persistentIndent) {
			this.#finishCall();
			this.#persistentIndent = null;
			this.#callsIndent = null;
		}

		const topLevel = line.match(TOP_LEVEL_KEY);
		const key = topLevel?.[1];
		if (key && !BUILT_IN_FIELDS[key] && !this.#current.serializedFields.includes(key)) {
			this.#current.serializedFields.push(key);
		}

		const script = line.match(SCRIPT_REFERENCE);
		if (script?.[1]) {
			this.#current.scriptGuid = script[1];
			this.#current.scriptLine = lineNumber;
		}

		const persistent = line.match(PERSISTENT_CALLS_KEY);
		if (persistent) {
			this.#persistentIndent = persistent[1]?.length ?? 0;
			this.#callsIndent = null;
			return;
		}
		if (this.#persistentIndent === null) return;

		const calls = line.match(CALLS_KEY);
		if (calls) {
			this.#callsIndent = calls[1]?.length ?? 0;
			return;
		}
		if (this.#callsIndent === null) return;

		const item = line.match(CALL_ITEM);
		if (item) {
			const itemIndent = item[1]?.length ?? 0;
			if (itemIndent < this.#callsIndent) return;
			if (this.#pendingCall && itemIndent <= this.#pendingCall.itemIndent) this.#finishCall();
			if (!this.#pendingCall) this.#pendingCall = { itemIndent };
		}
		if (!this.#pendingCall) return;

		const target = line.match(TARGET_KEY);
		if (target) {
			this.#pendingCall.targetIndent = target[1]?.length ?? indent;
			const fileId = target[2]?.match(FILE_ID)?.[1];
			if (fileId) this.#pendingCall.targetFileId = fileId;
			return;
		}
		if (this.#pendingCall.targetIndent !== undefined && indent > this.#pendingCall.targetIndent) {
			const nestedFileId = line.match(FILE_ID)?.[1];
			if (nestedFileId) this.#pendingCall.targetFileId = nestedFileId;
		}

		const assemblyType = line.match(ASSEMBLY_TYPE_KEY)?.[1];
		if (assemblyType !== undefined && scalar(assemblyType).length > 0) {
			this.#pendingCall.targetAssemblyTypeName = scalar(assemblyType);
		}
		const method = line.match(METHOD_KEY)?.[1];
		if (method !== undefined && scalar(method).length > 0) {
			this.#pendingCall.methodName = scalar(method);
			this.#pendingCall.line = lineNumber;
		}
	}

	finish(): UnityYamlParseResult {
		this.#finishComponent();
		if (!this.#sawFirstLine || !this.#validHeader) {
			this.#diagnostics.push({
				severity: "warning",
				file: this.#file,
				message: "binary serialization — enable Force Text in Editor settings",
			});
		}
		return { components: this.#components, diagnostics: this.#diagnostics };
	}

	#finishCall(): void {
		if (!this.#current || !this.#pendingCall) {
			this.#pendingCall = null;
			return;
		}
		const pending = this.#pendingCall;
		if (pending.methodName && pending.targetFileId && pending.line !== undefined) {
			const call: UnityPersistentCall = {
				file: this.#file,
				componentFileId: this.#current.fileId,
				methodName: pending.methodName,
				targetFileId: pending.targetFileId,
				line: pending.line,
			};
			if (pending.targetAssemblyTypeName) call.targetAssemblyTypeName = pending.targetAssemblyTypeName;
			this.#current.persistentCalls.push(call);
		}
		this.#pendingCall = null;
	}

	#finishComponent(): void {
		this.#finishCall();
		if (this.#current) {
			this.#current.serializedFields.sort();
			this.#components.push(this.#current);
		}
		this.#current = null;
		this.#persistentIndent = null;
		this.#callsIndent = null;
	}
}

function* linesFromText(text: string): Generator<string> {
	let start = 0;
	for (let i = 0; i <= text.length; i++) {
		if (i !== text.length && text.charCodeAt(i) !== 10) continue;
		const end = i > start && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
		yield text.slice(start, end);
		start = i + 1;
	}
}

export function parseUnityYaml(text: string, file: string): UnityYamlParseResult {
	const parser = new UnityYamlParser(file);
	let line = 1;
	for (const value of linesFromText(text)) parser.push(value, line++);
	return parser.finish();
}

export async function parseUnityYamlFile(absolutePath: string, file: string): Promise<UnityYamlParseResult> {
	const parser = new UnityYamlParser(file);
	const input = fs.createReadStream(absolutePath, { encoding: "utf8" });
	const lines = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
	let line = 1;
	for await (const value of lines) parser.push(value, line++);
	return parser.finish();
}
