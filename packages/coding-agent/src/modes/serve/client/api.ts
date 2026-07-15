/**
 * REST client + auth token handling for the omp serve web UI.
 *
 * Token precedence: `?token=` query (stored to localStorage and stripped from
 * the URL) → localStorage. All `/api/*` calls send it as a Bearer header;
 * WebSocket connects append it as a query parameter (browsers cannot set
 * headers on WS connects).
 */
const TOKEN_STORAGE_KEY = "omp-serve-token";

let token: string | null = null;

export class ApiAuthError extends Error {
	constructor() {
		super("unauthorized");
		this.name = "ApiAuthError";
	}
}

/** Read `?token=` once at boot, persist it, and strip it from the URL bar. */
export function initToken(): void {
	const url = new URL(window.location.href);
	const fromQuery = url.searchParams.get("token");
	if (fromQuery) {
		localStorage.setItem(TOKEN_STORAGE_KEY, fromQuery);
		url.searchParams.delete("token");
		history.replaceState(null, "", url.toString());
	}
	token = localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setToken(value: string): void {
	token = value;
	localStorage.setItem(TOKEN_STORAGE_KEY, value);
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
	const headers = new Headers(init?.headers);
	headers.set("accept", "application/json");
	if (init?.body !== undefined) headers.set("content-type", "application/json");
	if (token) headers.set("authorization", `Bearer ${token}`);
	const response = await fetch(path, { ...init, headers });
	if (response.status === 401) throw new ApiAuthError();
	const body: unknown = await response.json().catch(() => null);
	if (!response.ok) {
		let message = `${response.status} ${response.statusText}`;
		if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
			message = body.error;
		}
		throw new Error(message);
	}
	return body as T;
}

/** Absolute ws(s):// URL for a server path, with the auth token appended. */
export function wsUrl(path: string): string {
	const url = new URL(path, window.location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	if (token) url.searchParams.set("token", token);
	return url.toString();
}
