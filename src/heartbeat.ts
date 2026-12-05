import { InputError, isUuid, sleep } from "./util.js";

/** Where production heartbeat monitors are pinged. */
export const DEFAULT_INGEST_URL = "https://ingest.watchfor.io";

/** Ingest keeps at most this much of a ping's body (job output). */
export const MAX_BODY_BYTES = 10 * 1024;

/** Run ids WatchFor keeps; anything else is dropped from the ping. */
const RUN_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** What one heartbeat step reports, in ingest's terms. */
export type Signal =
	| { kind: "success" }
	| { kind: "start" }
	| { kind: "fail" }
	| { kind: "exit"; code: number }
	/** Nothing is sent: the job was cancelled or skipped. */
	| { kind: "none"; reason: string };

export interface PingTarget {
	/** The ingest origin, e.g. https://ingest.watchfor.io. */
	origin: string;
	/** The monitor's ping token: the secret part of the URL. */
	token: string;
}

/**
 * The `ping-url` input: the URL on the monitor's Setup tab, or only its
 * token for a production monitor. No error message repeats the value;
 * the token in it is what lets anyone ping the monitor.
 */
export function parsePingUrl(
	raw: string,
	usesDefaultBaseUrl: boolean,
): PingTarget {
	const text = raw.trim();
	if (text === "") {
		throw new InputError(
			"heartbeat needs `ping-url`: the URL on the heartbeat monitor's Setup tab (https://ingest.watchfor.io/p/…) or the ping-url output of a monitor step. Store it as a secret: anyone with the URL can ping the monitor.",
		);
	}
	if (!text.includes("/")) {
		if (!isUuid(text)) {
			throw new InputError(
				"ping-url: expected the full ping URL from the monitor's Setup tab, or its token (a UUID).",
			);
		}
		if (!usesDefaultBaseUrl) {
			throw new InputError(
				"ping-url: with a non-production base-url, pass the full ping URL from the monitor's Setup tab, not only the token.",
			);
		}
		return { origin: DEFAULT_INGEST_URL, token: text.toLowerCase() };
	}
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new InputError(
			"ping-url: not a URL. Copy it from the heartbeat monitor's Setup tab (https://ingest.watchfor.io/p/…).",
		);
	}
	const local = LOCAL_HOSTS.has(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
		throw new InputError(
			"ping-url: must start with https:// (the URL carries the monitor's token).",
		);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new InputError(
			"ping-url: remove the query string and anything after the token. Use run-id instead of ?rid=.",
		);
	}
	const m = /^\/p\/([^/]+)\/?$/.exec(url.pathname);
	if (!m) {
		if (/^\/p\/[^/]+\/./.test(url.pathname)) {
			throw new InputError(
				"ping-url: end it at the token, without /start, /fail or an exit code. Set `status` instead.",
			);
		}
		throw new InputError(
			"ping-url: expected https://ingest.watchfor.io/p/<token>, the URL on the heartbeat monitor's Setup tab.",
		);
	}
	const token = decodeURIComponent(m[1] as string);
	if (!TOKEN_RE.test(token)) {
		throw new InputError(
			"ping-url: the token after /p/ is not one WatchFor issues. Copy the URL again from the monitor's Setup tab.",
		);
	}
	return { origin: url.origin, token };
}

/**
 * The `status` input. Takes the values of `job.status`, `steps.<id>.outcome`
 * and GitLab's CI_JOB_STATUS as they are, so `status: ${{ job.status }}`
 * in an `if: always()` step reports how the job went.
 */
export function parseSignal(raw: string): Signal {
	const text = (raw.trim() || "success").toLowerCase();
	switch (text) {
		case "success":
		case "succeeded":
			return { kind: "success" };
		case "start":
			return { kind: "start" };
		case "fail":
		case "failure":
		case "failed":
			return { kind: "fail" };
		case "cancelled":
		case "canceled":
			return { kind: "none", reason: "the job was cancelled" };
		case "skipped":
			return { kind: "none", reason: "the job was skipped" };
	}
	if (/^\d{1,3}$/.test(text) && Number(text) <= 255) {
		return { kind: "exit", code: Number(text) };
	}
	throw new InputError(
		`status: use success, fail, start or an exit code 0-255; job.status values (success, failure, cancelled) work too (got "${raw.trim()}").`,
	);
}

export function parseRunId(raw: string): string {
	const text = raw.trim();
	if (text !== "" && !RUN_ID_RE.test(text)) {
		throw new InputError(
			"run-id: up to 64 letters, digits and . _ : - (WatchFor drops any other run id).",
		);
	}
	return text;
}

/** One run of a workflow: start and finish pings of the run pair up. */
export function defaultRunId(runId: string, runAttempt: string): string {
	if (!runId) return "";
	const rid = `${runId}-${runAttempt || "1"}`;
	return RUN_ID_RE.test(rid) ? rid : "";
}

/** The URL one ping goes to: /p/<token>[/start|/fail|/<code>][?rid=]. */
export function signalUrl(
	target: PingTarget,
	signal: Signal,
	runId: string,
): string {
	let path = `${target.origin}/p/${encodeURIComponent(target.token)}`;
	if (signal.kind === "start") path += "/start";
	else if (signal.kind === "fail") path += "/fail";
	else if (signal.kind === "exit") path += `/${signal.code}`;
	return runId ? `${path}?rid=${encodeURIComponent(runId)}` : path;
}

export function signalLabel(signal: Signal): string {
	switch (signal.kind) {
		case "success":
			return "success";
		case "start":
			return "start";
		case "fail":
			return "failure";
		case "exit":
			return `exit code ${signal.code}`;
		case "none":
			return "none";
	}
}

/** Cuts text to at most `max` UTF-8 bytes without splitting a character. */
export function cutBytes(text: string, max: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= max) return text;
	let end = max;
	// Step back over continuation bytes (10xxxxxx) to a character start.
	while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString("utf8");
}

export interface PingOptions {
	/** From signalUrl(); never logged. */
	url: string;
	body: string;
	userAgent: string;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	/** Retries after a network error, a 429 or a 5xx. */
	maxRetries?: number;
	/** Per attempt. */
	timeoutMs?: number;
	log?: (message: string) => void;
}

export interface PingResult {
	ok: boolean;
	/** HTTP status of the last answer; 0 when none came. */
	status: number;
	attempts: number;
	/** Why it failed, in one line without the URL. */
	detail: string;
}

const RETRY_AFTER_MAX_MS = 30_000;

function retryDelay(
	attempt: number,
	retryAfter: string | null,
	random: () => number,
): number {
	const seconds = retryAfter === null ? Number.NaN : Number(retryAfter);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1000, RETRY_AFTER_MAX_MS);
	}
	const base = Math.min(1000 * 2 ** attempt, RETRY_AFTER_MAX_MS);
	return Math.round(base * (1 + random() * 0.25));
}

function describeStatus(status: number, text: string): string {
	switch (status) {
		case 404:
			return "WatchFor does not know this ping URL (HTTP 404). Copy it again from the heartbeat monitor's Setup tab: it is not the monitor's id, and it stops working when the monitor is deleted.";
		case 429:
			return "the ping was rate limited (HTTP 429): more than 120 pings a minute for this monitor, or 600 from this runner's address.";
		case 503:
			return "WatchFor could not record the ping (HTTP 503).";
	}
	if (status >= 300 && status < 400) {
		return `the ping URL answered with a redirect (HTTP ${status}). Use the https:// URL from the monitor's Setup tab.`;
	}
	const said = text.trim().replace(/\s+/g, " ").slice(0, 120);
	return `WatchFor answered HTTP ${status}${said ? ` (${said})` : ""}.`;
}

function retryable(status: number): boolean {
	return status === 429 || status >= 500;
}

/**
 * Sends one ping. A 200 means WatchFor recorded it. Network errors,
 * timeouts, 429 and 5xx are retried with exponential backoff (honouring
 * Retry-After up to 30 s); a retried ping that did arrive the first time
 * is recorded twice, which a heartbeat monitor takes as one more check-in.
 */
export async function sendPing(opts: PingOptions): Promise<PingResult> {
	const doFetch = opts.fetch ?? fetch;
	const wait = opts.sleep ?? sleep;
	const random = opts.random ?? Math.random;
	const maxRetries = opts.maxRetries ?? 4;
	const timeoutMs = opts.timeoutMs ?? 15_000;
	let last: PingResult = { ok: false, status: 0, attempts: 0, detail: "" };
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		let retryAfter: string | null = null;
		try {
			const res = await doFetch(opts.url, {
				method: "POST",
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"User-Agent": opts.userAgent,
				},
				body: opts.body,
				redirect: "manual",
				signal: AbortSignal.timeout(timeoutMs),
			});
			const text = await res.text().catch(() => "");
			if (res.status === 200) {
				return { ok: true, status: 200, attempts: attempt + 1, detail: "" };
			}
			last = {
				ok: false,
				status: res.status,
				attempts: attempt + 1,
				detail: describeStatus(res.status, text),
			};
			if (!retryable(res.status)) return last;
			retryAfter = res.headers.get("retry-after");
		} catch (error) {
			const cause =
				error instanceof Error && error.cause instanceof Error
					? error.cause.message
					: error instanceof Error
						? error.message
						: String(error);
			last = {
				ok: false,
				status: 0,
				attempts: attempt + 1,
				detail:
					error instanceof Error && error.name === "TimeoutError"
						? `no answer within ${Math.round(timeoutMs / 1000)} s.`
						: `the ping could not be sent (${cause}).`,
			};
		}
		if (attempt < maxRetries) {
			const delay = retryDelay(attempt, retryAfter, random);
			opts.log?.(
				`Ping attempt ${attempt + 1} failed: ${last.detail} Retrying in ${Math.ceil(delay / 1000)} s.`,
			);
			await wait(delay);
		}
	}
	return last;
}
