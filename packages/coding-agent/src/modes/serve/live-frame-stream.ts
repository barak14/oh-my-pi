/**
 * Sequenced broadcast for one live session's outbound frames.
 *
 * Session events are stamped with a monotonic `serverSeq` and retained in a
 * bounded backlog, so a subscriber whose socket dropped mid-turn can name the
 * last frame it applied and receive only what it missed. Without it the only
 * recovery is re-fetching the whole transcript, which loses every frame that is
 * not persisted as a message (streaming deltas, command output, config changes)
 * and re-folds megabytes of history to learn nothing new.
 */

/**
 * The socket surface a live session needs: the stream writes frames, and the
 * registry closes subscribers when the session is disposed.
 * `ServerWebSocket` satisfies it structurally.
 */
export interface LiveSocket {
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

/**
 * Frames addressed to one socket's in-flight exchange rather than to session
 * state: RPC responses, and the host→client requests that await a reply.
 *
 * These are broadcast as-is but never sequenced or retained. A reconnecting
 * client has already failed its old requests (the correlation ids died with the
 * socket), so replaying them resolves nothing — and a single `get_messages`
 * response would evict the entire backlog on its own.
 */
const CORRELATED_FRAME_TYPES: Record<string, true> = {
	response: true,
	extension_ui_request: true,
	host_tool_call: true,
	host_tool_cancel: true,
	host_uri_request: true,
	host_uri_cancel: true,
};

/**
 * Backlog ceilings. Sized to cover a socket drop that outlasts a reconnect
 * backoff (capped at 10s client-side) during a dense streaming turn, without
 * letting one long-lived session pin an unbounded amount of memory.
 */
const MAX_BACKLOG_FRAMES = 2048;
const MAX_BACKLOG_CHARS = 4 * 1024 * 1024;

interface BacklogEntry {
	seq: number;
	payload: string;
}

/** Result of an attach that asked to resume from a known sequence number. */
export interface ResumeOutcome {
	/**
	 * True when the requested position was still covered by the backlog, so the
	 * replay brought the socket fully up to date and the client can keep the
	 * state it already has.
	 */
	resumed: boolean;
	/** Frames replayed onto the attaching socket. */
	replayed: number;
	/**
	 * Sequence number of the stream head — the newest frame this session has
	 * broadcast. Distinct from a frame's own `serverSeq`.
	 */
	streamSeq: number;
}

export class LiveFrameStream {
	readonly sockets = new Set<LiveSocket>();
	#seq = 0;
	/** Retained session-event frames, ascending by `seq`. */
	#backlog: BacklogEntry[] = [];
	#chars = 0;

	/**
	 * Sequence number of the newest broadcast frame; 0 before the first one.
	 * Reported to an attaching socket so a client that hydrates instead of
	 * resuming still learns where the stream currently stands.
	 */
	get seq(): number {
		return this.#seq;
	}

	/**
	 * Serialize one outbound frame and send it to every attached socket. Session
	 * events are sequenced and retained; correlated frames pass through
	 * untouched.
	 */
	broadcast(frame: object): void {
		const type = "type" in frame && typeof frame.type === "string" ? frame.type : undefined;
		if (type !== undefined && CORRELATED_FRAME_TYPES[type]) {
			const correlated = JSON.stringify(frame);
			for (const socket of this.sockets) socket.send(correlated);
			return;
		}
		const seq = ++this.#seq;
		// `serverSeq` rather than `seq`: the outbound frame union is open, and
		// several payloads already carry counters of their own.
		const payload = JSON.stringify({ ...frame, serverSeq: seq });
		this.#retain(seq, payload);
		for (const socket of this.sockets) socket.send(payload);
	}

	/**
	 * Replay everything after `afterSeq` onto one socket, before it joins the
	 * broadcast set. Returns `resumed: false` when the position is no longer
	 * covered, which tells the caller to make the client re-hydrate instead.
	 */
	resume(socket: LiveSocket, afterSeq: number): ResumeOutcome {
		const streamSeq = this.#seq;
		// A position this session never reached (a stale value, or a client that
		// counted frames from a different session) cannot be honoured.
		if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > streamSeq) {
			return { resumed: false, replayed: 0, streamSeq };
		}
		if (afterSeq === streamSeq) return { resumed: true, replayed: 0, streamSeq };
		const oldest = this.#backlog[0];
		// The client's next frame must still be retained; once eviction has passed
		// it, no amount of replay closes the gap.
		if (!oldest || oldest.seq > afterSeq + 1) {
			return { resumed: false, replayed: 0, streamSeq };
		}
		let replayed = 0;
		for (const entry of this.#backlog) {
			if (entry.seq <= afterSeq) continue;
			socket.send(entry.payload);
			replayed += 1;
		}
		return { resumed: true, replayed, streamSeq };
	}

	#retain(seq: number, payload: string): void {
		this.#backlog.push({ seq, payload });
		this.#chars += payload.length;
		// Oldest first. A single frame over the whole byte budget is still kept:
		// dropping it would strand its own sequence number, turning every later
		// resume into an unrecoverable gap.
		while (
			this.#backlog.length > MAX_BACKLOG_FRAMES ||
			(this.#chars > MAX_BACKLOG_CHARS && this.#backlog.length > 1)
		) {
			const dropped = this.#backlog.shift();
			if (!dropped) break;
			this.#chars -= dropped.payload.length;
		}
	}
}
