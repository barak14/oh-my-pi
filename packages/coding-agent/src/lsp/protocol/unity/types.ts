export type UnityAssetKind = "scene" | "prefab";

export interface UnityIndexDiagnostic {
	severity: "warning" | "error";
	file: string;
	line?: number;
	message: string;
}

export interface UnityPersistentCall {
	file: string;
	componentFileId: string;
	methodName: string;
	targetFileId: string;
	targetAssemblyTypeName?: string;
	line: number;
}

export interface UnityComponentDocument {
	file: string;
	kind: UnityAssetKind;
	fileId: string;
	line: number;
	scriptGuid?: string;
	scriptLine?: number;
	serializedFields: string[];
	persistentCalls: UnityPersistentCall[];
}

export interface UnityYamlParseResult {
	components: UnityComponentDocument[];
	diagnostics: UnityIndexDiagnostic[];
}

export interface UnityMetaIndex {
	guidToScript: Map<string, string>;
	scriptToGuid: Map<string, string>;
	diagnostics: UnityIndexDiagnostic[];
	filesScanned: number;
}

export interface UnityAnimationEvent {
	file: string;
	functionName: string;
	line: number;
}

export interface UnityAnimationParseResult {
	events: UnityAnimationEvent[];
	diagnostics: UnityIndexDiagnostic[];
}

export type UnityStringDispatcher =
	| "SendMessage"
	| "BroadcastMessage"
	| "SendMessageUpwards"
	| "Invoke"
	| "InvokeRepeating"
	| "StartCoroutine"
	| "StopCoroutine"
	| "CancelInvoke";

export interface UnityStringDispatchSite {
	file: string;
	dispatcher: UnityStringDispatcher;
	methodName: string;
	line: number;
}

export interface UnityIndexStats {
	metaFiles: number;
	yamlFiles: number;
	animationFiles: number;
	csharpFiles: number;
	components: number;
	persistentCalls: number;
	animationEvents: number;
	stringDispatchSites: number;
}

export interface UnityIndex {
	isUnityWorkspace: boolean;
	projectVersionFilePresent: boolean;
	unitySceneFilesInScope: number;
	guidToScript: Map<string, string>;
	scriptToGuid: Map<string, string>;
	components: UnityComponentDocument[];
	persistentCalls: UnityPersistentCall[];
	animationEvents: UnityAnimationEvent[];
	stringDispatchByMethod: Map<string, UnityStringDispatchSite[]>;
	diagnostics: UnityIndexDiagnostic[];
	stats: UnityIndexStats;
}
