import type { WatchFor } from "watchfor";
import type { Clock } from "../src/check.js";
import { createClient } from "../src/client.js";
import type { RunContext } from "../src/github.js";

export interface Call {
	method: string;
	path: string;
	query: URLSearchParams;
	headers: Headers;
	body: unknown;
}

export interface Reply {
	status?: number;
	body?: unknown;
	headers?: Record<string, string>;
}

export type Route = (call: Call) => Reply | Promise<Reply>;

/**
 * A stand-in for the WatchFor API: routes keyed "METHOD /path" (path
 * after /api/v1, without the query). Every request is recorded; an
 * unrouted request answers 404 like the real API.
 */
export function fakeApi(routes: Record<string, Route | Reply | Reply[]>) {
	const calls: Call[] = [];
	const queues = new Map<string, Reply[]>();
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		const method = (init?.method ?? "GET").toUpperCase();
		const path = url.pathname.replace(/^\/api\/v1/, "");
		const raw = typeof init?.body === "string" ? init.body : undefined;
		const call: Call = {
			method,
			path,
			query: url.searchParams,
			headers: new Headers(init?.headers),
			body: raw ? JSON.parse(raw) : undefined,
		};
		calls.push(call);
		const key = `${method} ${path}`;
		const route = routes[key];
		let reply: Reply;
		if (route === undefined) {
			reply = {
				status: 404,
				body: { error: { code: "not_found", message: `No route ${key}` } },
			};
		} else if (typeof route === "function") {
			reply = await route(call);
		} else if (Array.isArray(route)) {
			const queue = queues.get(key) ?? [...route];
			queues.set(key, queue);
			reply = (queue.length > 1 ? queue.shift() : queue[0]) as Reply;
		} else {
			reply = route;
		}
		return new Response(
			reply.body === undefined ? "" : JSON.stringify(reply.body),
			{
				status: reply.status ?? 200,
				headers: { "content-type": "application/json", ...reply.headers },
			},
		);
	};
	const client: WatchFor = createClient({
		apiKey: "wf_live_test_secret_key",
		baseUrl: "https://watchfor.test",
		fetch: fetchImpl,
		maxRetries: 0,
	});
	return { calls, client, fetch: fetchImpl };
}

export function apiError(status: number, code: string, message: string): Reply {
	return { status, body: { error: { code, message } } };
}

export function list<T>(data: T[], extra: Record<string, unknown> = {}) {
	return {
		body: {
			object: "list",
			data,
			has_more: false,
			next_cursor: null,
			...extra,
		},
	};
}

export const ctx: RunContext = {
	repository: "acme/shop",
	sha: "0123456789abcdef0123456789abcdef01234567",
	refName: "main",
	workflow: "Deploy",
	runId: "4242",
	runAttempt: "1",
	runNumber: "17",
	serverUrl: "https://github.com",
	processId: "00000000-0000-4000-8000-000000000000",
};

/** A clock that moves only when the code under test sleeps. */
export function fakeClock(start = Date.parse("2026-12-04T20:00:00Z")) {
	let now = start;
	const clock: Clock & { advance: (ms: number) => void } = {
		now: () => now,
		sleep: async (ms: number) => {
			now += ms;
		},
		advance: (ms: number) => {
			now += ms;
		},
	};
	return clock;
}

export const silentLog = { info: () => {}, warning: () => {} };
