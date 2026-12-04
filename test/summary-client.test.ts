import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	ACTION_VERSION,
	createClient,
	dashboardOrigin,
	describeApiError,
} from "../src/client.js";
import type { CheckResult } from "../src/evaluate.js";
import { defaultWindowName, idempotencyKey } from "../src/github.js";
import { cell, renderCheckSummary, resultsJson } from "../src/summary.js";
import { apiError, ctx, fakeApi } from "./helpers.js";

const results: CheckResult[] = [
	{
		kind: "monitor",
		label: "Checkout | EU",
		target: "https://shop.example.com/checkout",
		outcome: "pass",
		detail: "HTTP 200 in 120 ms",
		location: "Frankfurt, Germany",
		link: "https://watchfor.io/dashboard/organization/monitors/m1",
	},
	{
		kind: "diagnostic",
		label: "TLS grade",
		target: "shop.example.com",
		outcome: "fail",
		detail: "grade C, below min-grade B",
		location: "Vilnius, Lithuania",
		grade: "C",
		notes: ["max C: TLS 1.0 enabled — Disable TLS 1.0"],
	},
];

describe("renderCheckSummary", () => {
	it("renders a verdict, one escaped row per check and the notes of what failed", () => {
		const md = renderCheckSummary(results, "failed", {
			failOn: "error",
			checkedAt: new Date("2026-12-04T20:15:49.123Z"),
		});
		expect(md).toContain("### WatchFor check failed");
		expect(md).toContain(
			"2 checks: 1 passed, 1 failed. The job fails on: failures.",
		);
		expect(md).toContain("| Check | Target | Result | Details | Location |");
		expect(md).toContain(
			"| Monitor: [Checkout \\| EU](https://watchfor.io/dashboard/organization/monitors/m1) | https://shop.example.com/checkout | Passed | HTTP 200 in 120 ms | Frankfurt, Germany |",
		);
		expect(md).toContain(
			"| Live check: TLS grade | shop.example.com | Failed | grade C, below min-grade B | Vilnius, Lithuania |",
		);
		expect(md).toContain(
			"**TLS grade**\n\n- max C: TLS 1.0 enabled — Disable TLS 1.0",
		);
		expect(md).toContain("at 2026-12-04T20:15:49Z");
	});

	it("never lets a cell break the table or inject HTML", () => {
		expect(cell("a|b\nc <script>")).toBe("a\\|b c &lt;script&gt;");
	});
});

describe("resultsJson", () => {
	it("has stable keys", () => {
		expect(JSON.parse(resultsJson(results))[1]).toEqual({
			kind: "diagnostic",
			name: "TLS grade",
			target: "shop.example.com",
			outcome: "fail",
			detail: "grade C, below min-grade B",
			location: "Vilnius, Lithuania",
			grade: "C",
			url: null,
		});
	});
});

describe("client", () => {
	it("matches the package version", () => {
		const pkg = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		expect(ACTION_VERSION).toBe(pkg.version);
	});

	it("retries a 503 on an idempotent request and identifies itself", async () => {
		let n = 0;
		const seen: string[] = [];
		const fetchImpl: typeof fetch = async (_input, init) => {
			seen.push(new Headers(init?.headers).get("User-Agent") ?? "");
			n++;
			return n === 1
				? new Response(
						JSON.stringify({
							error: { code: "internal_error", message: "busy" },
						}),
						{ status: 503 },
					)
				: new Response(
						JSON.stringify({ object: "api_key_identity", scope: "write" }),
						{ status: 200 },
					);
		};
		const client = createClient({
			apiKey: "k",
			baseUrl: "https://watchfor.test",
			fetch: fetchImpl,
			maxRetries: 2,
		});
		const me = await client.me();
		expect(me.scope).toBe("write");
		expect(n).toBe(2);
		expect(seen[0]).toMatch(/^watchfor-action\/\d+\.\d+\.\d+ watchfor-js\/\d+/);
	});

	it("explains a refused key without repeating it", async () => {
		const api = fakeApi({
			"GET /me": apiError(401, "unauthorized", "Invalid API key"),
		});
		const error = await api.client.me().catch((e: unknown) => e);
		const message = describeApiError(error, "Checking the key");
		expect(message).toMatch(/API key was refused \(401 unauthorized\)/);
		expect(message).not.toContain("wf_live_test_secret_key");
	});

	it("adds the read+write hint to scope refusals", async () => {
		const api = fakeApi({
			"POST /maintenance-windows": apiError(
				403,
				"forbidden",
				"This API key is read-only; create maintenance windows needs the write scope",
			),
		});
		const error = await api.client.maintenanceWindows
			.create({
				name: "x",
				startsAt: "2026-12-04T20:00:00Z",
				durationMinutes: 5,
				monitorTags: ["a"],
			})
			.catch((e: unknown) => e);
		expect(describeApiError(error, "Opening")).toMatch(/read\+write scope\.$/);
	});

	it("builds dashboard links from either form of the base URL", () => {
		expect(dashboardOrigin("https://watchfor.io")).toBe("https://watchfor.io");
		expect(dashboardOrigin("https://watchfor.io/api/v1/")).toBe(
			"https://watchfor.io",
		);
	});
});

describe("github context", () => {
	it("names the window after the repository and commit", () => {
		expect(defaultWindowName(ctx)).toBe("Deploy acme/shop@0123456");
		expect(defaultWindowName({ ...ctx, repository: "", sha: "" })).toBe(
			"Deploy deploy",
		);
	});

	it("derives idempotency keys from the step, purpose and body", () => {
		const a = idempotencyKey(ctx, "maintenance", "{}");
		expect(a).toBe(idempotencyKey(ctx, "maintenance", "{}"));
		expect(a).not.toBe(idempotencyKey(ctx, "maintenance", "{1}"));
		expect(a).not.toBe(
			idempotencyKey({ ...ctx, processId: "other" }, "maintenance", "{}"),
		);
		expect(a.length).toBeLessThanOrEqual(255);
	});
});
