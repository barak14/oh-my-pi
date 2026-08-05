import { describe, expect, it } from "bun:test";
import { LiveFrameStream, type LiveSocket } from "./live-frame-stream";

function fakeSocket(): LiveSocket & { sent: string[] } {
	const sent: string[] = [];
	return {
		sent,
		send(data: string) {
			sent.push(data);
		},
		close() {},
	};
}

function frames(socket: { sent: string[] }): unknown[] {
	return socket.sent.map(payload => JSON.parse(payload));
}

describe("LiveFrameStream", () => {
	it("stamps session events with ascending serverSeq and leaves correlated frames alone", () => {
		const stream = new LiveFrameStream();
		const socket = fakeSocket();
		stream.sockets.add(socket);

		stream.broadcast({ type: "agent_start" });
		stream.broadcast({ type: "response", id: "r1", command: "get_messages", success: true });
		stream.broadcast({ type: "message_end", message: { role: "assistant" } });

		expect(frames(socket)).toEqual([
			{ type: "agent_start", serverSeq: 1 },
			{ type: "response", id: "r1", command: "get_messages", success: true },
			{ type: "message_end", message: { role: "assistant" }, serverSeq: 2 },
		]);
		expect(stream.seq).toBe(2);
	});

	it("replays only the frames a resuming socket missed, in order", () => {
		const stream = new LiveFrameStream();
		const attached = fakeSocket();
		stream.sockets.add(attached);
		for (const text of ["a", "b", "c"]) stream.broadcast({ type: "command_output", text });

		const rejoining = fakeSocket();
		const outcome = stream.resume(rejoining, 1);

		expect(outcome).toEqual({ resumed: true, replayed: 2, streamSeq: 3 });
		expect(frames(rejoining)).toEqual([
			{ type: "command_output", text: "b", serverSeq: 2 },
			{ type: "command_output", text: "c", serverSeq: 3 },
		]);
		// Replay is targeted: the already-attached socket sees nothing extra.
		expect(attached.sent).toHaveLength(3);
	});

	it("treats a socket already at the head as resumed with nothing to replay", () => {
		const stream = new LiveFrameStream();
		stream.broadcast({ type: "agent_start" });

		const socket = fakeSocket();
		expect(stream.resume(socket, 1)).toEqual({ resumed: true, replayed: 0, streamSeq: 1 });
		expect(socket.sent).toEqual([]);
	});

	it("resumes a socket that attached before any frame was broadcast", () => {
		const stream = new LiveFrameStream();
		const socket = fakeSocket();

		expect(stream.resume(socket, 0)).toEqual({ resumed: true, replayed: 0, streamSeq: 0 });
	});

	it("refuses a position that eviction has passed", () => {
		const stream = new LiveFrameStream();
		// Six ~1 MiB frames overrun the 4 MiB retention budget, so the earliest
		// sequence numbers are no longer coverable.
		const bulk = "x".repeat(1024 * 1024);
		for (let index = 0; index < 6; index += 1) stream.broadcast({ type: "command_output", text: bulk });

		const stale = fakeSocket();
		expect(stream.resume(stale, 1)).toEqual({ resumed: false, replayed: 0, streamSeq: 6 });
		expect(stale.sent).toEqual([]);

		// The tail is still covered, so a recent position replays normally.
		const recent = fakeSocket();
		expect(stream.resume(recent, 5)).toEqual({ resumed: true, replayed: 1, streamSeq: 6 });
	});

	it("refuses a position the session never reached", () => {
		const stream = new LiveFrameStream();
		stream.broadcast({ type: "agent_start" });
		const socket = fakeSocket();

		expect(stream.resume(socket, 9).resumed).toBe(false);
		expect(stream.resume(socket, -1).resumed).toBe(false);
		expect(stream.resume(socket, Number.NaN).resumed).toBe(false);
		expect(socket.sent).toEqual([]);
	});
});
