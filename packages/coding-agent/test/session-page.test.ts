/**
 * Contract tests for {@link listSessionsPage}: newest-first ordering, correct
 * offset/limit slicing that partitions the full set, a stable `total`, and the
 * deliberate omission of lifecycle `status` (the paged list UI never shows it).
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { listSessionsPage } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const SESSION_DIR = "/sessions/project";

// MemorySessionStorage stamps a file's mtime from Date.now(); a controlled clock
// makes newest-first ordering deterministic without any real delay.
let clockMs = 1_700_000_000_000;

function writeSession(storage: MemorySessionStorage, id: string): void {
	clockMs += 1000;
	setSystemTime(new Date(clockMs));
	storage.writeTextSync(
		`${SESSION_DIR}/${id}.jsonl`,
		[
			JSON.stringify({ type: "session", id, cwd: "/repo", title: id, timestamp: "2026-07-01T00:00:00.000Z" }),
			JSON.stringify({ type: "message", message: { role: "user", content: `prompt ${id}` } }),
			"",
		].join("\n"),
	);
}

afterEach(() => {
	setSystemTime();
});

describe("listSessionsPage", () => {
	it("returns newest-first pages that partition the full set with a stable total", async () => {
		const storage = new MemorySessionStorage();
		for (const id of ["a", "b", "c", "d", "e"]) writeSession(storage, id);

		const full = await listSessionsPage(SESSION_DIR, storage, 0, 100);
		expect(full.total).toBe(5);
		// Newest write first.
		expect(full.sessions.map(s => s.id)).toEqual(["e", "d", "c", "b", "a"]);

		const page0 = await listSessionsPage(SESSION_DIR, storage, 0, 2);
		const page1 = await listSessionsPage(SESSION_DIR, storage, 2, 2);
		const page2 = await listSessionsPage(SESSION_DIR, storage, 4, 2);

		expect(page0.total).toBe(5);
		expect(page1.total).toBe(5);
		expect(page2.total).toBe(5);

		expect(page0.sessions.map(s => s.id)).toEqual(["e", "d"]);
		expect(page1.sessions.map(s => s.id)).toEqual(["c", "b"]);
		// Last page is a partial slice.
		expect(page2.sessions.map(s => s.id)).toEqual(["a"]);

		// Concatenated pages reproduce the full ordering with no overlap or gaps.
		const paged = [...page0.sessions, ...page1.sessions, ...page2.sessions].map(s => s.id);
		expect(paged).toEqual(full.sessions.map(s => s.id));
	});

	it("omits lifecycle status and reports first-message metadata", async () => {
		const storage = new MemorySessionStorage();
		writeSession(storage, "only");

		const { sessions, total } = await listSessionsPage(SESSION_DIR, storage, 0, 10);
		expect(total).toBe(1);
		expect(sessions[0]?.status).toBeUndefined();
		expect(sessions[0]?.firstMessage).toBe("prompt only");
	});

	it("returns an empty page past the end", async () => {
		const storage = new MemorySessionStorage();
		writeSession(storage, "a");

		const page = await listSessionsPage(SESSION_DIR, storage, 10, 5);
		expect(page.total).toBe(1);
		expect(page.sessions).toEqual([]);
	});
});
