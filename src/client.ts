import { WatchFor, WatchForError } from "watchfor";

export const ACTION_VERSION = "1.0.0";
export const USER_AGENT = `watchfor-action/${ACTION_VERSION}`;

export interface ClientOptions {
	apiKey: string;
	baseUrl: string;
	/** Injected in tests. */
	fetch?: typeof fetch;
	/** Retries per call after a 429 or a 5xx; tests set 0. */
	maxRetries?: number;
}

/**
 * The official SDK, set up for CI: retries 429 and 5xx with backoff (POSTs
 * only when they carry an idempotency key), honours Retry-After up to 30 s,
 * and identifies itself as watchfor-action so the organization's activity
 * log shows where a change came from.
 */
export function createClient(opts: ClientOptions): WatchFor {
	const baseFetch = opts.fetch ?? fetch;
	const withUserAgent: typeof fetch = (input, init) => {
		const headers = new Headers(init?.headers);
		const sdk = headers.get("User-Agent");
		headers.set("User-Agent", sdk ? `${USER_AGENT} ${sdk}` : USER_AGENT);
		return baseFetch(input, { ...init, headers });
	};
	return new WatchFor({
		apiKey: opts.apiKey,
		baseUrl: opts.baseUrl,
		fetch: withUserAgent,
		maxRetries: opts.maxRetries ?? 4,
		maxRetryDelayMs: 30_000,
		// Live diagnostics (a Lighthouse audit, the diagnose-target bundle)
		// can take most of a minute.
		timeoutMs: 100_000,
	});
}

/**
 * One line a person can act on, for any failure of an API call. The API's
 * own message comes first (it names the field or the limit); a hint is
 * added where the fix is on the workflow side.
 */
export function describeApiError(error: unknown, action: string): string {
	if (!(error instanceof WatchForError)) {
		return `${action}: ${error instanceof Error ? error.message : String(error)}`;
	}
	const base = `${action}: ${error.message}`;
	switch (error.status) {
		case 0:
			return `${base}. Check base-url and that the runner can reach it.`;
		case 401:
			return `${action}: the API key was refused (401 ${error.code}). Check the secret passed as api-key; keys are created in WatchFor under Settings → API keys.`;
		case 403:
			if (/scope|read-only|write/i.test(error.message)) {
				return `${base}. This needs a key with read+write scope.`;
			}
			return base;
		case 404:
			return base;
		case 429:
			return error.retryAfterSeconds !== undefined
				? `${base} (retry after ${Math.ceil(error.retryAfterSeconds)} s)`
				: base;
		default:
			if (error.status >= 500) {
				return `${base} (HTTP ${error.status}; retried with backoff). See https://status.watchfor.io for incidents.`;
			}
			return base;
	}
}

export function isApiError(
	error: unknown,
	status: number,
	code?: string,
): error is WatchForError {
	return (
		error instanceof WatchForError &&
		error.status === status &&
		(code === undefined || error.code === code)
	);
}

/** The dashboard origin for links: the base URL without /api/v1. */
export function dashboardOrigin(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
}
