import type { UnityStringDispatcher, UnityStringDispatchSite } from "./types";

const DISPATCH_CALL =
	/\b(SendMessage|BroadcastMessage|SendMessageUpwards|Invoke|InvokeRepeating|StartCoroutine|StopCoroutine|CancelInvoke)\s*\(\s*(?:@"((?:[^"]|"")*)"|"((?:\\.|[^"\\])*)")/g;

function decodeRegularString(value: string): string {
	return value.replace(/\\([\\"'0abfnrtv])/g, (_match, escaped: string) => {
		const replacements: Record<string, string> = {
			"0": "\0",
			a: "\x07",
			b: "\b",
			f: "\f",
			n: "\n",
			r: "\r",
			t: "\t",
			v: "\v",
			"\\": "\\",
			'"': '"',
			"'": "'",
		};
		return replacements[escaped] ?? escaped;
	});
}

export function scanUnityStringDispatch(text: string, file: string): UnityStringDispatchSite[] {
	const sites: UnityStringDispatchSite[] = [];
	let line = 1;
	let countedThrough = 0;
	DISPATCH_CALL.lastIndex = 0;
	for (let match = DISPATCH_CALL.exec(text); match; match = DISPATCH_CALL.exec(text)) {
		for (let i = countedThrough; i < match.index; i++) {
			if (text.charCodeAt(i) === 10) line++;
		}
		countedThrough = match.index;
		const dispatcher = match[1] as UnityStringDispatcher | undefined;
		const verbatim = match[2];
		const regular = match[3];
		if (!dispatcher || (verbatim === undefined && regular === undefined)) continue;
		const methodName = verbatim !== undefined ? verbatim.replace(/""/g, '"') : decodeRegularString(regular ?? "");
		if (methodName.length === 0) continue;
		sites.push({ file, dispatcher, methodName, line });
	}
	return sites;
}
