/**
 * R4 — local-fallback healthcheck probe.
 *
 * When the routing chain selects a local provider (Ollama / llama.cpp /
 * LM Studio / vLLM), we don't know that the user has actually launched
 * the server. Routing through to a dead local endpoint surfaces as a
 * transport error which is worse than just walking past it.
 *
 * Before committing to a local entry, the resolver consults this probe.
 * It hits the provider's discovery endpoint with a short timeout; the
 * result is cached for `PROBE_TTL_MS` so repeated dispatches inside the
 * same session don't pay the round-trip every time.
 *
 * Failure semantics mirror the usage cache: a probe that errors is
 * treated as `reachable: false` for the cache lifetime, then re-tried.
 * Probing a provider that has no known healthcheck path returns
 * `{ reachable: true, source: "unknown" }` — we don't have evidence to
 * skip it, so we let the chain advance.
 */

const PROBE_TTL_MS = 5_000;
const PROBE_TIMEOUT_MS = 1_000;

/** Provider IDs we know how to probe locally. Others return `reachable: true`. */
const LOCAL_PROBE_PATHS: Record<string, string> = {
	ollama: "/api/tags",
	"llama.cpp": "/v1/models",
	"lm-studio": "/v1/models",
	vllm: "/v1/models",
};

export interface ProbeResult {
	reachable: boolean;
	/** "ok" | "unreachable" | "unknown" — explains how `reachable` was decided. */
	source: "ok" | "unreachable" | "unknown";
	/** ms epoch of the probe; cache TTL keys off this. */
	checkedAt: number;
}

export interface LocalProbeOptions {
	/**
	 * Resolves a provider ID (`ollama`, `llama.cpp`, …) to its base URL.
	 * Typically backed by `modelRegistry.getProviderBaseUrl(providerId)`
	 * or settings-derived overrides.
	 */
	resolveBaseUrl: (providerId: string) => string | undefined;
	/** For testing — override Date.now() and fetch. */
	now?: () => number;
	fetch?: typeof globalThis.fetch;
	/** Override TTL. Defaults to PROBE_TTL_MS. */
	ttlMs?: number;
	/** Override timeout. Defaults to PROBE_TIMEOUT_MS. */
	timeoutMs?: number;
}

/**
 * Per-provider, TTL-cached healthcheck. One instance per session;
 * synchronously consulted by the resolver at chain-walk time after an
 * async `ensure` step has primed it.
 */
export class LocalProbeCache {
	readonly #resolveBaseUrl: (providerId: string) => string | undefined;
	readonly #now: () => number;
	readonly #fetch: typeof globalThis.fetch;
	readonly #ttlMs: number;
	readonly #timeoutMs: number;

	#entries = new Map<string, ProbeResult>();
	#inflight = new Map<string, Promise<ProbeResult>>();

	constructor(options: LocalProbeOptions) {
		this.#resolveBaseUrl = options.resolveBaseUrl;
		this.#now = options.now ?? (() => Date.now());
		this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
		this.#ttlMs = options.ttlMs ?? PROBE_TTL_MS;
		this.#timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
	}

	/**
	 * Async — primes the cache for a provider. The resolver calls
	 * `ensure` for each local provider in the chain before walking,
	 * then reads with sync `get` once the priming is settled.
	 *
	 * Concurrent calls for the same provider coalesce.
	 */
	async ensure(providerId: string): Promise<ProbeResult> {
		const cached = this.#entries.get(providerId);
		if (cached && this.#now() - cached.checkedAt < this.#ttlMs) return cached;

		const inflight = this.#inflight.get(providerId);
		if (inflight) return inflight;

		const promise = this.#probe(providerId);
		this.#inflight.set(providerId, promise);
		try {
			const result = await promise;
			this.#entries.set(providerId, result);
			return result;
		} finally {
			this.#inflight.delete(providerId);
		}
	}

	/**
	 * Sync read against the cache. Returns `undefined` if no probe has
	 * landed yet (call `ensure` first). Resolver MUST `ensure` for every
	 * local provider in the chain before walking; once primed, this
	 * read is the dispatch-time path.
	 */
	get(providerId: string): ProbeResult | undefined {
		const cached = this.#entries.get(providerId);
		if (!cached) return undefined;
		if (this.#now() - cached.checkedAt >= this.#ttlMs) return undefined;
		return cached;
	}

	async #probe(providerId: string): Promise<ProbeResult> {
		const path = LOCAL_PROBE_PATHS[providerId];
		if (!path) {
			// Not a local provider we know how to probe — let it through.
			return { reachable: true, source: "unknown", checkedAt: this.#now() };
		}

		const baseUrl = this.#resolveBaseUrl(providerId);
		if (!baseUrl) {
			// User hasn't configured a base URL — server can't be running.
			return { reachable: false, source: "unreachable", checkedAt: this.#now() };
		}

		const url = joinUrl(baseUrl, path);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

		try {
			const response = await this.#fetch(url, { signal: controller.signal, method: "GET" });
			// Any 2xx/3xx/4xx response means the server is up. 5xx and
			// network errors mean it isn't.
			const reachable = response.status < 500;
			return {
				reachable,
				source: reachable ? "ok" : "unreachable",
				checkedAt: this.#now(),
			};
		} catch {
			return { reachable: false, source: "unreachable", checkedAt: this.#now() };
		} finally {
			clearTimeout(timer);
		}
	}
}

function joinUrl(baseUrl: string, path: string): string {
	const trimmedBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
	const trimmedPath = path.startsWith("/") ? path : `/${path}`;
	return `${trimmedBase}${trimmedPath}`;
}

/** Provider IDs the probe knows how to handle. Useful for callers that want to skip probing for cloud providers. */
export function isLocalProvider(providerId: string): boolean {
	return providerId in LOCAL_PROBE_PATHS;
}

/** Extract the providerId from a chain entry pattern (`ollama/qwen3.6:27b` → `ollama`). */
export function extractProviderId(pattern: string): string | undefined {
	const trimmed = pattern.trim();
	if (!trimmed) return undefined;
	const slashIdx = trimmed.indexOf("/");
	if (slashIdx <= 0) return undefined;
	return trimmed.slice(0, slashIdx);
}
