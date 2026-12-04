import { describe, expect, it } from "vitest";
import type { DiagnosticCatalogEntry } from "watchfor";
import { checkMonitors, runDiagnostics, targetFor } from "../src/check.js";
import type { MonitorRef } from "../src/resolve.js";
import {
	apiError,
	ctx,
	fakeApi,
	fakeClock,
	list,
	silentLog,
} from "./helpers.js";

const MID = "0b1a7ade-c74f-449b-9a3c-0477b007f779";
const shop = {
	id: MID,
	name: "Shop",
	type: "http",
	target: "https://shop.example.com",
	status: "up",
} as MonitorRef;
const opts = { timeoutSeconds: 300, baseUrl: "https://watchfor.io" };

function check(at: number, over: Record<string, unknown> = {}) {
	return {
		object: "check",
		timestamp: new Date(at).toISOString().replace(/\.\d{3}Z$/, ".000Z"),
		success: true,
		status_code: 200,
		duration_ms: 120,
		location_name: "Frankfurt, Germany",
		...over,
	};
}

describe("checkMonitors", () => {
	it("checks now, waits for a check from after the deploy and judges it", async () => {
		const clock = fakeClock();
		const start = clock.now();
		let polls = 0;
		const api = fakeApi({
			[`POST /monitors/${MID}/check-now`]: {
				status: 202,
				body: { object: "check_now", status: "dispatched" },
			},
			// The first read still shows the scheduled check from before the deploy.
			[`GET /monitors/${MID}/checks`]: () => {
				polls++;
				return list(
					polls === 1
						? [check(start - 240_000)]
						: [check(start + 2_000), check(start - 240_000)],
				);
			},
			[`GET /monitors/${MID}`]: {
				body: {
					id: MID,
					status: "up",
					status_reason: "ok",
					alerting_state: null,
				},
			},
		});
		const [r] = await checkMonitors(api.client, [shop], opts, silentLog, clock);
		expect(r).toMatchObject({
			kind: "monitor",
			label: "Shop",
			outcome: "pass",
			detail: "HTTP 200 in 120 ms",
			location: "Frankfurt, Germany",
			link: `https://watchfor.io/dashboard/organization/monitors/${MID}`,
		});
		expect(polls).toBe(2);
	});

	it("waits for the next scheduled check when the check-now allowance is spent", async () => {
		const clock = fakeClock();
		const start = clock.now();
		const api = fakeApi({
			[`POST /monitors/${MID}/check-now`]: apiError(
				429,
				"rate_limited",
				"Check-now is limited to 1 per hour per monitor on your plan — the next one is allowed at 2026-12-04T21:15:49.891Z",
			),
			[`GET /monitors/${MID}/checks`]: () =>
				clock.now() - start >= 60_000
					? list([check(start + 55_000)])
					: list([check(start - 5_000)]),
			[`GET /monitors/${MID}`]: {
				body: { id: MID, status: "up", status_reason: "ok" },
			},
		});
		const info: string[] = [];
		const [r] = await checkMonitors(
			api.client,
			[shop],
			opts,
			{ info: (m) => info.push(m), warning: () => {} },
			clock,
		);
		expect(r?.outcome).toBe("pass");
		expect(info.join("\n")).toMatch(
			/Waiting for its next scheduled check instead/,
		);
	});

	it("reports an error when no result arrives in time", async () => {
		const clock = fakeClock();
		const api = fakeApi({
			[`POST /monitors/${MID}/check-now`]: { status: 202, body: {} },
			[`GET /monitors/${MID}/checks`]: list([]),
		});
		const [r] = await checkMonitors(
			api.client,
			[shop],
			{ ...opts, timeoutSeconds: 30 },
			silentLog,
			clock,
		);
		expect(r).toMatchObject({
			outcome: "error",
			detail: "no check result within 30 s",
		});
	});

	it("skips a paused monitor and reports a refused check-now", async () => {
		const clock = fakeClock();
		const other = {
			...shop,
			id: "1e2d3c4b-0000-4000-8000-000000000000",
			name: "IPv6 only",
		};
		const api = fakeApi({
			[`POST /monitors/${other.id}/check-now`]: apiError(
				409,
				"conflict",
				"None of the monitor's locations has IPv6",
			),
		});
		const results = await checkMonitors(
			api.client,
			[{ ...shop, status: "paused" }, other],
			opts,
			silentLog,
			clock,
		);
		expect(results.map((r) => r.outcome)).toEqual(["skip", "error"]);
		expect(results[1]?.detail).toBe(
			"check now: None of the monitor's locations has IPv6",
		);
	});

	it("refuses a selection that is too large to check in one step", async () => {
		const api = fakeApi({});
		const many = Array.from({ length: 26 }, (_, i) => ({
			...shop,
			id: `${i}`,
		}));
		await expect(
			checkMonitors(api.client, many, opts, silentLog, fakeClock()),
		).rejects.toThrow(/at most 25/);
	});
});

describe("targetFor", () => {
	const entry = (field: string, description = "") =>
		({
			slug: "x",
			target: { field, description },
		}) as unknown as DiagnosticCatalogEntry;
	it("gives host checks a hostname and HTTP checks the URL", () => {
		const url = "https://shop.example.com/health";
		expect(targetFor(entry("host"), url)).toBe("shop.example.com");
		expect(targetFor(entry("domain"), url)).toBe("shop.example.com");
		expect(targetFor(entry("url"), url)).toBe(url);
		expect(targetFor(entry("target", "http(s) endpoint URL"), url)).toBe(url);
		expect(targetFor(entry("target", "IP address, or a hostname"), url)).toBe(
			"shop.example.com",
		);
	});
});

describe("runDiagnostics", () => {
	const catalog = {
		body: {
			object: "list",
			has_more: false,
			data: [
				{
					slug: "http-headers",
					label: "HTTP headers",
					aliases: ["headers-check"],
					target: { field: "url", description: "http(s) URL" },
				},
				{
					slug: "ssl-check",
					label: "SSL certificate",
					aliases: [],
					target: { field: "host", description: "Hostname" },
				},
			],
		},
	};

	it("runs each check against the right form of the target", async () => {
		const api = fakeApi({
			"GET /diagnostics": catalog,
			"POST /diagnostics/http-headers": (call) => ({
				body: {
					object: "diagnostic_run",
					tool: "http-headers",
					target: (call.body as { target: string }).target,
					success: true,
					error: null,
					location: { name: "Vilnius, Lithuania" },
					result: { response: { status_code: 503 } },
					remaining: 10,
				},
			}),
			"POST /diagnostics/ssl-check": (call) => ({
				body: {
					object: "diagnostic_run",
					tool: "ssl-check",
					target: (call.body as { target: string }).target,
					success: true,
					error: null,
					location: { name: "Vilnius, Lithuania" },
					result: { response: { valid: true, days_until_expiry: 80 } },
					remaining: 10,
				},
			}),
		});
		const results = await runDiagnostics(
			api.client,
			{
				diagnostics: ["headers-check", "ssl-check"],
				url: "https://shop.example.com/health",
				diagnosticOptions: { "ssl-check": { port: 8443 } },
				expectedStatus: [[200, 399]],
				minGrade: null,
			},
			ctx,
			silentLog,
		);
		expect(
			results.map((r) => [r.label, r.target, r.outcome, r.detail]),
		).toEqual([
			[
				"HTTP headers",
				"https://shop.example.com/health",
				"fail",
				"HTTP 503, expected 200-399",
			],
			["SSL certificate", "shop.example.com", "pass", "valid 80 more days"],
		]);
		const ssl = api.calls.find((c) => c.path === "/diagnostics/ssl-check");
		expect(ssl?.body).toEqual({
			target: "shop.example.com",
			options: { port: 8443 },
		});
		expect(ssl?.headers.get("Idempotency-Key")).toMatch(
			/^watchfor-action:diagnostic:/,
		);
	});

	it("names the available checks for an unknown slug", async () => {
		const api = fakeApi({ "GET /diagnostics": catalog });
		await expect(
			runDiagnostics(
				api.client,
				{
					diagnostics: ["speedtest"],
					url: "https://x.dev",
					diagnosticOptions: {},
					expectedStatus: [[200, 399]],
					minGrade: null,
				},
				ctx,
				silentLog,
			),
		).rejects.toThrow(
			/"speedtest" is not a live check\. Available: http-headers, ssl-check, diagnose-target/,
		);
	});

	it("keeps going when one check cannot run", async () => {
		const api = fakeApi({
			"GET /diagnostics": catalog,
			"POST /diagnostics/http-headers": apiError(
				429,
				"rate_limited",
				"http-headers: hourly allowance spent",
			),
		});
		const [r] = await runDiagnostics(
			api.client,
			{
				diagnostics: ["http-headers"],
				url: "https://x.dev",
				diagnosticOptions: {},
				expectedStatus: [[200, 399]],
				minGrade: null,
			},
			ctx,
			silentLog,
		);
		expect(r).toMatchObject({
			outcome: "error",
			detail: "could not run: http-headers: hourly allowance spent",
		});
	});
});
