import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildUnityMetaIndex } from "@oh-my-pi/pi-coding-agent/lsp/protocol/unity/meta-index";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unity-meta-"));
});

afterEach(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

async function writeFixture(relative: string, content: string): Promise<void> {
	const absolute = path.join(cwd, relative);
	await fs.mkdir(path.dirname(absolute), { recursive: true });
	await Bun.write(absolute, content);
}

describe("Unity script GUID metadata index", () => {
	it("builds guid-to-script and script-to-guid maps under Assets and Packages", async () => {
		await writeFixture("Assets/Scripts/PlayerController.cs.meta", "fileFormatVersion: 2\nguid: playerguid123\n");
		await writeFixture(
			"Packages/com.game.core/Runtime/CoreService.cs.meta",
			"fileFormatVersion: 2\nguid: coreguid456\n",
		);

		const index = await buildUnityMetaIndex(cwd);

		expect(index.filesScanned).toBe(2);
		expect(index.guidToScript.get("playerguid123")).toBe("Assets/Scripts/PlayerController.cs");
		expect(index.guidToScript.get("coreguid456")).toBe("Packages/com.game.core/Runtime/CoreService.cs");
		expect(index.scriptToGuid.get("Assets/Scripts/PlayerController.cs")).toBe("playerguid123");
		expect(index.scriptToGuid.get("Packages/com.game.core/Runtime/CoreService.cs")).toBe("coreguid456");
	});

	it("ignores non-script metadata", async () => {
		await writeFixture("Assets/Scenes/Main.unity.meta", "fileFormatVersion: 2\nguid: sceneguid\n");
		await writeFixture("Assets/Textures/Icon.png.meta", "fileFormatVersion: 2\nguid: textureguid\n");

		const index = await buildUnityMetaIndex(cwd);

		expect(index.filesScanned).toBe(0);
		expect(index.guidToScript.size).toBe(0);
		expect(index.scriptToGuid.size).toBe(0);
	});
});
