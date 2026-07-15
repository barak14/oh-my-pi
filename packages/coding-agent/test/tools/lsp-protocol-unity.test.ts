import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as clientModule from "@oh-my-pi/pi-coding-agent/lsp/client";
import { clearAllForTest } from "@oh-my-pi/pi-coding-agent/lsp/protocol/indexer-cache";
import { runProtocol } from "@oh-my-pi/pi-coding-agent/lsp/protocol/protocol-dispatch";
import type { LspClient } from "@oh-my-pi/pi-coding-agent/lsp/types";

let cwd: string;
let clients: LspClient[];

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unity-protocol-"));
	clearAllForTest();
	clients = [];
	vi.spyOn(clientModule, "getClientByLanguages").mockImplementation(() => clients);
});

afterEach(async () => {
	vi.restoreAllMocks();
	clearAllForTest();
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeFixture(relative: string, content: string): Promise<void> {
	const absolute = path.join(cwd, relative);
	await fs.mkdir(path.dirname(absolute), { recursive: true });
	await Bun.write(absolute, content);
}

async function createUnityWorkspace(): Promise<void> {
	await writeFixture("ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 6000.0.1f1\n");
	await writeFixture(
		"Assets/Scripts/PlayerController.cs",
		`using UnityEngine;
public class PlayerController : MonoBehaviour {
  void Update() {}
  void BeginSpawning() { Invoke("SpawnLoop", 1f); }
  void SpawnLoop() {}
}
`,
	);
	await writeFixture("Assets/Scripts/PlayerController.cs.meta", "fileFormatVersion: 2\nguid: playercontrollerguid\n");
	await writeFixture(
		"Assets/Scenes/Main.unity",
		`%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!114 &200
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_GameObject: {fileID: 100}
  m_Enabled: 1
  m_Script: {fileID: 11500000, guid: playercontrollerguid, type: 3}
  health: 100
  spawnDelay: 1
  onSpawn:
    m_PersistentCalls:
      m_Calls:
      - m_Target: {fileID: 200}
        m_MethodName: SpawnLoop
      - m_Target: {fileID: 999}
        m_MethodName: SpawnLoop
`,
	);
	await writeFixture(
		"Assets/Animations/Spawn.anim",
		`%YAML 1.1
--- !u!74 &7400000
AnimationClip:
  m_Events:
  - time: 0.5
    functionName: SpawnLoop
`,
	);
}

describe("Unity protocol family", () => {
	it("resolves a script GUID and reports attach sites with serialized fields", async () => {
		await createUnityWorkspace();

		const result = await runProtocol({ name: "unity", mode: "script", target: "PlayerController" }, { cwd });

		expect(result.success).toBe(true);
		expect(result.output).toContain("Unity script: Assets/Scripts/PlayerController.cs");
		expect(result.output).toContain("guid: playercontrollerguid");
		expect(result.output).toContain("Assets/Scenes/Main.unity — 1 instance(s)");
		expect(result.output).toContain("serialized fields: health, onSpawn, spawnDelay");
		expect(result.output).toContain("[source=index confidence=high partial=false scope=workspace]");

		const pathResult = await runProtocol(
			{ name: "unity", mode: "script", target: "Assets/Scripts/PlayerController.cs" },
			{ cwd },
		);
		expect(pathResult.success).toBe(true);
		expect(pathResult.output).toContain("guid: playercontrollerguid");
	});

	it("honors workspace skipRoots when indexing Unity assets", async () => {
		await createUnityWorkspace();
		await writeFixture(".omp/scope.yaml", "skipRoots:\n  - Assets/Scenes\n");

		const result = await runProtocol({ name: "unity", mode: "script", target: "PlayerController" }, { cwd });

		expect(result.success).toBe(true);
		expect(result.output).toContain("Attach sites: 0 component instance(s)");
		expect(result.output).not.toContain("serialized fields: health");
	});

	it("assembles best-effort usage sections, dispatch sites, animation events, and unresolved receivers", async () => {
		await createUnityWorkspace();

		const result = await runProtocol(
			{ name: "unity", mode: "usages", target: "PlayerController.SpawnLoop" },
			{ cwd },
		);

		expect(result.success).toBe(true);
		expect(result.output).toContain("1. LSP references");
		expect(result.output).toContain("partial — no live C# language server");
		expect(result.output).toContain("2. UnityEvent wiring — 2 persistent call(s)");
		expect(result.output).toContain("receiver: PlayerController");
		expect(result.output).toContain("receiver: unresolved");
		expect(result.output).toContain("3. Animation events — 1 name-only match(es)");
		expect(result.output).toContain("Assets/Animations/Spawn.anim:6");
		expect(result.output).toContain("4. String dispatch — 1 site(s)");
		expect(result.output).toContain('Assets/Scripts/PlayerController.cs:4  Invoke("SpawnLoop")');
		expect(result.output).toContain("5. Engine-message flag");
	});

	it("keeps indexed usage sources when a live C# server round-trip fails", async () => {
		await createUnityWorkspace();
		clients.push({ name: "csharp", config: { command: "csharp", fileTypes: [".cs"] } } as unknown as LspClient);
		vi.spyOn(clientModule, "sendRequest").mockRejectedValue(new Error("server disconnected"));

		const result = await runProtocol(
			{ name: "unity", mode: "usages", target: "PlayerController.SpawnLoop" },
			{ cwd },
		);

		expect(result.success).toBe(true);
		expect(result.output).toContain("partial — one or more C# LSP requests failed");
		expect(result.output).toContain("2. UnityEvent wiring — 2 persistent call(s)");
		expect(result.output).toContain("4. String dispatch — 1 site(s)");
	});

	it("puts the engine-message warning before usage sections", async () => {
		await createUnityWorkspace();

		const result = await runProtocol(
			{ name: "unity", mode: "usages", target: "PlayerController", method: "Update" },
			{ cwd },
		);

		expect(result.success).toBe(true);
		expect(result.output.startsWith("Unity engine-message flag: name matches a Unity message")).toBe(true);
		expect(result.output).toContain("invoked by the engine; zero code references is expected");
	});

	it("returns a structured failure naming the Unity workspace checks", async () => {
		const result = await runProtocol({ name: "unity", mode: "script", target: "Missing" }, { cwd });

		expect(result).toEqual({
			success: false,
			output:
				"No Unity workspace index is available.\nCheck failed: neither ProjectSettings/ProjectVersion.txt nor any .unity file was found in the configured scope.",
		});
	});
});
