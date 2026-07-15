import { describe, expect, it } from "bun:test";
import { scanUnityStringDispatch } from "@oh-my-pi/pi-coding-agent/lsp/protocol/unity/string-dispatch";

describe("Unity string dispatch scanner", () => {
	it("captures dispatcher kind, literal method name, and one-indexed line", () => {
		const sites = scanUnityStringDispatch(
			`class Spawner {
  void Start() {
    Invoke("SpawnLoop", 1f);
    gameObject.SendMessage("TakeDamage", 5);
    StartCoroutine(@"Run""Quoted");
  }
}
`,
			"Assets/Scripts/Spawner.cs",
		);

		expect(sites).toEqual([
			{ file: "Assets/Scripts/Spawner.cs", dispatcher: "Invoke", methodName: "SpawnLoop", line: 3 },
			{ file: "Assets/Scripts/Spawner.cs", dispatcher: "SendMessage", methodName: "TakeDamage", line: 4 },
			{ file: "Assets/Scripts/Spawner.cs", dispatcher: "StartCoroutine", methodName: 'Run"Quoted', line: 5 },
		]);
	});

	it("skips nameof expressions, non-literal arguments, and no-argument calls", () => {
		const sites = scanUnityStringDispatch(
			`Invoke(nameof(SpawnLoop), 1f);
SendMessage(methodName);
CancelInvoke();
StopCoroutine(GetRoutineName());
`,
			"Assets/Scripts/Skip.cs",
		);
		expect(sites).toEqual([]);
	});
});
