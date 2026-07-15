import { describe, expect, it } from "bun:test";
import { parseUnityAnimation } from "@oh-my-pi/pi-coding-agent/lsp/protocol/unity/anim-parser";
import { parseUnityYaml } from "@oh-my-pi/pi-coding-agent/lsp/protocol/unity/yaml-parser";

const MODERN_PREFAB = `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!114 &200
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_GameObject: {fileID: 100}
  m_Enabled: 1
  m_Script: {fileID: 11500000, guid: abc123, type: 3}
  moveSpeed: 6
  onSpawn:
    m_PersistentCalls:
      m_Calls:
      - m_Target: {fileID: 300}
        m_TargetAssemblyTypeName: Game.Spawner, Assembly-CSharp
        m_MethodName: Spawn
`;

const LEGACY_SCENE = `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!114 &400
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_Script: {fileID: 11500000, guid: def456, type: 3}
  lives: 3
  callbacks:
    persistentCalls:
      m_Calls:
      - m_Target: {fileID: 401}
        m_MethodName: ResetPlayer
`;

describe("Unity YAML parser", () => {
	it("extracts attach edges, serialized fields, and modern persistent calls with source lines", () => {
		const parsed = parseUnityYaml(MODERN_PREFAB, "Assets/Player.prefab");
		expect(parsed.diagnostics).toEqual([]);
		expect(parsed.components).toHaveLength(1);
		expect(parsed.components[0]).toMatchObject({
			file: "Assets/Player.prefab",
			kind: "prefab",
			fileId: "200",
			scriptGuid: "abc123",
			scriptLine: 8,
			serializedFields: ["moveSpeed", "onSpawn"],
		});
		expect(parsed.components[0]?.persistentCalls).toEqual([
			{
				file: "Assets/Player.prefab",
				componentFileId: "200",
				methodName: "Spawn",
				targetFileId: "300",
				targetAssemblyTypeName: "Game.Spawner, Assembly-CSharp",
				line: 15,
			},
		]);
	});

	it("accepts the pre-2019 persistentCalls spelling", () => {
		const parsed = parseUnityYaml(LEGACY_SCENE, "Assets/Legacy.unity");
		expect(parsed.components[0]?.serializedFields).toEqual(["callbacks", "lives"]);
		expect(parsed.components[0]?.persistentCalls).toEqual([
			{
				file: "Assets/Legacy.unity",
				componentFileId: "400",
				methodName: "ResetPlayer",
				targetFileId: "401",
				line: 12,
			},
		]);
	});

	it("diagnoses binary serialization without throwing", () => {
		const parsed = parseUnityYaml("not yaml: \\u0000\\u0001", "Assets/Binary.prefab");
		expect(parsed.components).toEqual([]);
		expect(parsed.diagnostics).toEqual([
			{
				severity: "warning",
				file: "Assets/Binary.prefab",
				message: "binary serialization — enable Force Text in Editor settings",
			},
		]);
	});

	it("extracts animation event function names with source lines", () => {
		const parsed = parseUnityAnimation(
			`%YAML 1.1
--- !u!74 &7400000
AnimationClip:
  m_Name: Attack
  m_Events:
  - time: 0.5
    functionName: DealDamage
  - time: 0.8
    functionName: FinishAttack
`,
			"Assets/Attack.anim",
		);
		expect(parsed.diagnostics).toEqual([]);
		expect(parsed.events).toEqual([
			{ file: "Assets/Attack.anim", functionName: "DealDamage", line: 7 },
			{ file: "Assets/Attack.anim", functionName: "FinishAttack", line: 9 },
		]);
	});
});
