import { describe, expect, it } from "vitest";
import {
	cutBytes,
	DEFAULT_INGEST_URL,
	defaultRunId,
	parsePingUrl,
	parseRunId,
	parseSignal,
	sendPing,
	signalUrl,
} from "../src/heartbeat.js";
import { parseInputs } from "../src/inputs.js";

const TOKEN = "3f9c2a51-7b44-4c1e-9d0a-5e8f6b2c1d70";
const PING = `https://ingest.watchfor.io/p/${TOKEN}`;

function reader(values: Record<string, string>) {
	return (name: string) => values[name] ?? "";
}

/** Calls parsePingUrl and returns the error message it throws. */
function pingError(raw: string, usesDefaultBaseUrl = true): string {
	try {
		parsePingUrl(raw, usesDefaultBaseUrl);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error(`no error for ${raw}`);
}

describe("parsePingUrl", () => {
	it("takes the URL from the Setup tab", () => {
		expect(parsePingUrl(PING, true)).toEqual({
			origin: DEFAULT_INGEST_URL,
			token: TOKEN,
		});
		expect(parsePingUrl(`  ${PING}/  `, true).token).toBe(TOKEN);
		expect(
			parsePingUrl(`https://ingest-stage.example.net/p/${TOKEN}`, false),
		).toEqual({ origin: "https://ingest-stage.example.net", token: TOKEN });
	});

	it("takes a bare token for production only", () => {
		expect(parsePingUrl(TOKEN.toUpperCase(), true)).toEqual({
			origin: DEFAULT_INGEST_URL,
			token: TOKEN,
		});
		expect(pingError(TOKEN, false)).toMatch(/non-production base-url/);
		expect(pingError("Nightly build")).toMatch(/token \(a UUID\)/);
	});

	it("refuses plain http except on the local machine", () => {
		expect(pingError(`http://ingest.watchfor.io/p/${TOKEN}`)).toMatch(
			/must start with https:\/\//,
		);
		expect(parsePingUrl(`http://127.0.0.1:8787/p/${TOKEN}`, true)).toEqual({
			origin: "http://127.0.0.1:8787",
			token: TOKEN,
		});
	});

	it("wants the signal in status and the run id in run-id, not in the URL", () => {
		expect(pingError(`${PING}/fail`)).toMatch(/Set `status` instead/);
		expect(pingError(`${PING}/0`)).toMatch(/Set `status` instead/);
		expect(pingError(`${PING}?rid=abc`)).toMatch(/Use run-id/);
		expect(pingError("https://ingest.watchfor.io/ping/abc")).toMatch(
			/expected https:\/\/ingest\.watchfor\.io\/p\/<token>/,
		);
		expect(pingError("")).toMatch(/heartbeat needs `ping-url`/);
	});

	it("never repeats the token in an error", () => {
		for (const raw of [
			`http://ingest.watchfor.io/p/${TOKEN}`,
			`${PING}/start`,
			`${PING}?rid=1`,
			`${PING}#x`,
			`https://ingest.watchfor.io/p/${TOKEN}%25%25`,
		]) {
			expect(pingError(raw)).not.toContain(TOKEN);
		}
	});
});

describe("parseSignal", () => {
	it("maps every accepted value to what ingest understands", () => {
		expect(parseSignal("")).toEqual({ kind: "success" });
		expect(parseSignal("Success")).toEqual({ kind: "success" });
		expect(parseSignal("start")).toEqual({ kind: "start" });
		expect(parseSignal("fail")).toEqual({ kind: "fail" });
		// job.status and GitLab's CI_JOB_STATUS, passed as they are.
		expect(parseSignal("failure")).toEqual({ kind: "fail" });
		expect(parseSignal("failed")).toEqual({ kind: "fail" });
		expect(parseSignal("cancelled").kind).toBe("none");
		expect(parseSignal("canceled").kind).toBe("none");
		expect(parseSignal("skipped").kind).toBe("none");
		expect(parseSignal("0")).toEqual({ kind: "exit", code: 0 });
		expect(parseSignal("137")).toEqual({ kind: "exit", code: 137 });
	});

	it("refuses anything else, including codes outside 0-255", () => {
		expect(() => parseSignal("256")).toThrow(/exit code 0-255/);
		expect(() => parseSignal("-1")).toThrow(/exit code 0-255/);
		expect(() => parseSignal("done")).toThrow(/got "done"/);
	});
});

describe("run ids", () => {
	it("defaults to the workflow run and attempt", () => {
		expect(defaultRunId("9876543210", "2")).toBe("9876543210-2");
		expect(defaultRunId("9876543210", "")).toBe("9876543210-1");
		expect(defaultRunId("", "1")).toBe("");
	});

	it("accepts only run ids WatchFor keeps", () => {
		expect(parseRunId(" nightly-2026.12.05:ios ")).toBe(
			"nightly-2026.12.05:ios",
		);
		expect(parseRunId("")).toBe("");
		expect(() => parseRunId("has space")).toThrow(/run-id/);
		expect(() => parseRunId("x".repeat(65))).toThrow(/run-id/);
	});
});

describe("signalUrl", () => {
	const target = { origin: DEFAULT_INGEST_URL, token: TOKEN };

	it("builds the ingest path for each signal", () => {
		expect(signalUrl(target, { kind: "success" }, "")).toBe(PING);
		expect(signalUrl(target, { kind: "start" }, "")).toBe(`${PING}/start`);
		expect(signalUrl(target, { kind: "fail" }, "")).toBe(`${PING}/fail`);
		expect(signalUrl(target, { kind: "exit", code: 0 }, "")).toBe(`${PING}/0`);
		expect(signalUrl(target, { kind: "exit", code: 2 }, "")).toBe(`${PING}/2`);
	});

	it("adds the run id as ?rid=", () => {
		expect(signalUrl(target, { kind: "start" }, "4242-1")).toBe(
			`${PING}/start?rid=4242-1`,
		);
		expect(signalUrl(target, { kind: "success" }, "a:b")).toBe(
			`${PING}?rid=a%3Ab`,
		);
	});
});

describe("cutBytes", () => {
	it("keeps text that fits and never splits a character", () => {
		expect(cutBytes("short", 10)).toBe("short");
		expect(cutBytes("ąčę", 4)).toBe("ąč");
		expect(cutBytes("ąčę", 5)).toBe("ąč");
		expect(Buffer.byteLength(cutBytes("€".repeat(5000), 10_240))).toBe(10_239);
	});
});

interface Sent {
	url: string;
	init: RequestInit;
}

/** A fake ingest: answers in order (the last one repeats); an Error is thrown. */
function fakeIngest(answers: Array<Response | Error>) {
	const sent: Sent[] = [];
	const queue = [...answers];
	const fetchImpl: typeof fetch = async (input, init) => {
		sent.push({ url: String(input), init: init ?? {} });
		const next = (queue.length > 1 ? queue.shift() : queue[0]) as
			| Response
			| Error;
		if (next instanceof Error) throw next;
		return next.clone();
	};
	const waits: number[] = [];
	const sleep = async (ms: number) => {
		waits.push(ms);
	};
	return { sent, waits, fetch: fetchImpl, sleep };
}

const ok = () => new Response("OK", { status: 200 });
const url = `${PING}/fail?rid=4242-1`;

describe("sendPing", () => {
	it("POSTs the body as text with the action's user agent", async () => {
		const ingest = fakeIngest([ok()]);
		const result = await sendPing({
			url,
			body: "GitHub Actions: Nightly #17 — https://github.com/acme/app/actions/runs/4242",
			userAgent: "watchfor-action/1.1.0",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
		});
		expect(result).toEqual({ ok: true, status: 200, attempts: 1, detail: "" });
		expect(ingest.sent).toHaveLength(1);
		const [call] = ingest.sent as [Sent];
		expect(call.url).toBe(url);
		expect(call.init.method).toBe("POST");
		expect(call.init.redirect).toBe("manual");
		const headers = new Headers(call.init.headers);
		expect(headers.get("user-agent")).toBe("watchfor-action/1.1.0");
		expect(headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(call.init.body).toMatch(/^GitHub Actions: Nightly #17/);
		expect(ingest.waits).toEqual([]);
	});

	it("retries a 503 after its Retry-After", async () => {
		const ingest = fakeIngest([
			new Response("temporarily unavailable", {
				status: 503,
				headers: { "Retry-After": "30" },
			}),
			ok(),
		]);
		const logged: string[] = [];
		const result = await sendPing({
			url,
			body: "",
			userAgent: "ua",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
			log: (m) => logged.push(m),
		});
		expect(result.ok).toBe(true);
		expect(result.attempts).toBe(2);
		expect(ingest.waits).toEqual([30_000]);
		expect(logged[0]).toMatch(/attempt 1 failed.*HTTP 503.*Retrying in 30 s/);
	});

	it("caps Retry-After at 30 seconds", async () => {
		const ingest = fakeIngest([
			new Response("", { status: 503, headers: { "Retry-After": "600" } }),
			ok(),
		]);
		await sendPing({
			url,
			body: "",
			userAgent: "ua",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
		});
		expect(ingest.waits).toEqual([30_000]);
	});

	it("retries network errors and 429 with exponential backoff, then gives up", async () => {
		const ingest = fakeIngest([
			new TypeError("fetch failed", {
				cause: new Error("getaddrinfo ENOTFOUND ingest.watchfor.io"),
			}),
			new Response("rate limited", { status: 429 }),
			new Response("bad gateway", { status: 502 }),
		]);
		const result = await sendPing({
			url,
			body: "",
			userAgent: "ua",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
			random: () => 0,
		});
		expect(result.ok).toBe(false);
		expect(result.attempts).toBe(5);
		expect(result.status).toBe(502);
		expect(ingest.sent).toHaveLength(5);
		expect(ingest.waits).toEqual([1000, 2000, 4000, 8000]);
	});

	it("explains a network error by its cause", async () => {
		const ingest = fakeIngest([
			new TypeError("fetch failed", {
				cause: new Error("getaddrinfo ENOTFOUND ingest.watchfor.io"),
			}),
		]);
		const result = await sendPing({
			url,
			body: "",
			userAgent: "ua",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
			maxRetries: 0,
		});
		expect(result).toEqual({
			ok: false,
			status: 0,
			attempts: 1,
			detail:
				"the ping could not be sent (getaddrinfo ENOTFOUND ingest.watchfor.io).",
		});
	});

	it("reports a timeout as no answer", async () => {
		const timeout = new DOMException(
			"The operation was aborted due to timeout",
			"TimeoutError",
		);
		const ingest = fakeIngest([timeout]);
		const result = await sendPing({
			url,
			body: "",
			userAgent: "ua",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
			maxRetries: 1,
		});
		expect(result.attempts).toBe(2);
		expect(result.detail).toBe("no answer within 15 s.");
	});

	it("does not retry an unknown ping URL, and says what to do", async () => {
		const ingest = fakeIngest([new Response("not found", { status: 404 })]);
		const result = await sendPing({
			url,
			body: "",
			userAgent: "ua",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
		});
		expect(result.ok).toBe(false);
		expect(result.attempts).toBe(1);
		expect(result.detail).toMatch(
			/does not know this ping URL \(HTTP 404\).*Setup tab/,
		);
		expect(result.detail).not.toContain(TOKEN);
	});

	it("does not follow a redirect (it would drop the body)", async () => {
		const ingest = fakeIngest([
			new Response("", {
				status: 308,
				headers: { Location: `https://elsewhere.example/p/${TOKEN}` },
			}),
		]);
		const result = await sendPing({
			url,
			body: "",
			userAgent: "ua",
			fetch: ingest.fetch,
			sleep: ingest.sleep,
		});
		expect(result.attempts).toBe(1);
		expect(result.detail).toMatch(/redirect \(HTTP 308\)/);
		expect(result.detail).not.toContain(TOKEN);
	});
});

describe("parseInputs for heartbeat", () => {
	it("needs no API key", () => {
		const i = parseInputs(
			reader({ command: "heartbeat", "ping-url": PING, status: "failure" }),
		);
		expect(i.command).toBe("heartbeat");
		expect(i.apiKey).toBe("");
		expect(i.ping).toEqual({ origin: DEFAULT_INGEST_URL, token: TOKEN });
		expect(i.signal).toEqual({ kind: "fail" });
		expect(i.runId).toBe("");
	});

	it("needs the ping URL", () => {
		expect(() => parseInputs(reader({ command: "heartbeat" }))).toThrow(
			/heartbeat needs `ping-url`/,
		);
	});

	it("checks status and run-id up front", () => {
		expect(() =>
			parseInputs(
				reader({ command: "heartbeat", "ping-url": PING, status: "ok" }),
			),
		).toThrow(/status:/);
		expect(() =>
			parseInputs(
				reader({ command: "heartbeat", "ping-url": PING, "run-id": "a b" }),
			),
		).toThrow(/run-id:/);
	});

	it("leaves the heartbeat inputs alone for other commands", () => {
		const i = parseInputs(
			reader({
				"api-key": "k",
				command: "check",
				monitors: "Shop",
				status: "not-a-status",
			}),
		);
		expect(i.ping).toBeNull();
		expect(i.signal).toEqual({ kind: "success" });
	});

	it("still needs the API key for every other command", () => {
		expect(() =>
			parseInputs(reader({ command: "monitor", name: "x", url: "https://x" })),
		).toThrow(/api-key is empty/);
	});
});
