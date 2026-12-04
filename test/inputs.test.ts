import { describe, expect, it } from "vitest";
import { parseInputs, parseStatusRanges } from "../src/inputs.js";
import { hostOf, parseDurationMinutes, parseList } from "../src/util.js";

function reader(values: Record<string, string>) {
	return (name: string) => values[name] ?? "";
}

const base = { "api-key": "wf_live_x", command: "check", monitors: "Shop" };

describe("parseInputs", () => {
	it("applies the documented defaults", () => {
		const i = parseInputs(reader(base));
		expect(i.baseUrl).toBe("https://watchfor.io");
		expect(i.durationMinutes).toBe(30);
		expect(i.close).toBe("end");
		expect(i.failOn).toBe("error");
		expect(i.timeoutSeconds).toBe(300);
		expect(i.type).toBe("http");
		expect(i.excludeFromUptime).toBe(true);
		expect(i.expectedStatus).toEqual([[200, 399]]);
		expect(i.minGrade).toBeNull();
		expect(i.config).toBeUndefined();
	});

	it("explains a missing api key without echoing anything secret", () => {
		expect(() => parseInputs(reader({ command: "check" }))).toThrow(
			/api-key is empty.*Settings → API keys/,
		);
	});

	it("lists the valid commands for a typo", () => {
		expect(() =>
			parseInputs(reader({ ...base, command: "maintainance" })),
		).toThrow(
			/maintenance, maintenance-start, maintenance-end, check, monitor, monitor-delete/,
		);
	});

	it("needs monitors or tags for a maintenance window", () => {
		expect(() =>
			parseInputs(reader({ "api-key": "k", command: "maintenance" })),
		).toThrow(/monitors.*tags/);
		const i = parseInputs(
			reader({
				"api-key": "k",
				command: "maintenance",
				tags: "Prod, team:web",
			}),
		);
		expect(i.tags).toEqual(["prod", "team:web"]);
	});

	it("needs an id or a name to end a window", () => {
		expect(() =>
			parseInputs(reader({ "api-key": "k", command: "maintenance-end" })),
		).toThrow(/maintenance-id/);
	});

	it("needs a url for diagnostics", () => {
		expect(() =>
			parseInputs(
				reader({
					"api-key": "k",
					command: "check",
					diagnostics: "http-headers",
				}),
			),
		).toThrow(/url/);
	});

	it("validates monitor names and targets", () => {
		expect(() =>
			parseInputs(
				reader({ "api-key": "k", command: "monitor", url: "https://x.dev" }),
			),
		).toThrow(/name/);
		expect(() =>
			parseInputs(
				reader({
					"api-key": "k",
					command: "monitor",
					name: "x".repeat(51),
					url: "https://x.dev",
				}),
			),
		).toThrow(/50 characters/);
		expect(() =>
			parseInputs(reader({ "api-key": "k", command: "monitor", name: "pr-1" })),
		).toThrow(/url/);
		// A heartbeat has no target.
		expect(
			parseInputs(
				reader({
					"api-key": "k",
					command: "monitor",
					name: "cron",
					type: "heartbeat",
				}),
			).type,
		).toBe("heartbeat");
	});

	it("never deletes by tag alone", () => {
		expect(() =>
			parseInputs(
				reader({ "api-key": "k", command: "monitor-delete", tags: "preview" }),
			),
		).toThrow(/tag alone never deletes/);
	});

	it("parses JSON inputs and rejects non-objects", () => {
		const i = parseInputs(
			reader({
				"api-key": "k",
				command: "monitor",
				name: "pr-1",
				url: "https://pr-1.example.dev",
				config: '{"notificationGroupIds": []}',
				interval: "5m",
			}),
		);
		expect(i.config).toEqual({ notificationGroupIds: [] });
		expect(i.interval).toBe(300);
		expect(() =>
			parseInputs(reader({ ...base, "diagnostic-options": "[1]" })),
		).toThrow(/JSON object/);
		expect(() =>
			parseInputs(reader({ ...base, "diagnostic-options": "{" })),
		).toThrow(/not valid JSON/);
	});

	it("bounds duration, timeout and grade", () => {
		expect(() => parseInputs(reader({ ...base, duration: "2m" }))).toThrow(
			/5 minutes to 30 days/,
		);
		expect(() => parseInputs(reader({ ...base, duration: "31d" }))).toThrow(
			/5 minutes to 30 days/,
		);
		expect(() => parseInputs(reader({ ...base, timeout: "5" }))).toThrow(
			/timeout/,
		);
		expect(() => parseInputs(reader({ ...base, "min-grade": "E" }))).toThrow(
			/A\+, A, B, C, D, F/,
		);
		expect(parseInputs(reader({ ...base, "min-grade": "a+" })).minGrade).toBe(
			"A+",
		);
	});

	it("refuses a base-url that is not http(s)", () => {
		expect(() =>
			parseInputs(reader({ ...base, "base-url": "watchfor.io" })),
		).toThrow(/https:\/\//);
		expect(
			parseInputs(reader({ ...base, "base-url": "https://stage.example/" }))
				.baseUrl,
		).toBe("https://stage.example");
	});
});

describe("parseList", () => {
	it("splits commas on one line and lines otherwise", () => {
		expect(parseList("a, b ,c")).toEqual(["a", "b", "c"]);
		expect(parseList("Checkout, EU\nCheckout, US\n")).toEqual([
			"Checkout, EU",
			"Checkout, US",
		]);
		expect(parseList("  ")).toEqual([]);
		expect(parseList("a\na\n# comment\n\nb")).toEqual(["a", "b"]);
	});
});

describe("parseDurationMinutes", () => {
	it("reads minutes and units", () => {
		expect(parseDurationMinutes("45", "d")).toBe(45);
		expect(parseDurationMinutes("45m", "d")).toBe(45);
		expect(parseDurationMinutes("2h", "d")).toBe(120);
		expect(parseDurationMinutes("1h30m", "d")).toBe(90);
		expect(parseDurationMinutes("1d", "d")).toBe(1440);
		expect(() => parseDurationMinutes("soon", "duration")).toThrow(
			/not a duration/,
		);
		expect(() => parseDurationMinutes("10x", "duration")).toThrow(
			/not a duration/,
		);
	});
});

describe("parseStatusRanges", () => {
	it("reads codes, ranges and classes", () => {
		expect(parseStatusRanges("200")).toEqual([[200, 200]]);
		expect(parseStatusRanges("2xx,301")).toEqual([
			[200, 299],
			[301, 301],
		]);
		expect(parseStatusRanges("200-399")).toEqual([[200, 399]]);
		expect(() => parseStatusRanges("ok")).toThrow(/expected-status/);
		expect(() => parseStatusRanges("399-200")).toThrow(/expected-status/);
	});
});

describe("hostOf", () => {
	it("takes the hostname of a URL and leaves anything else alone", () => {
		expect(hostOf("https://shop.example.com/health?x=1")).toBe(
			"shop.example.com",
		);
		expect(hostOf("https://[2001:db8::1]:8443/")).toBe("2001:db8::1");
		expect(hostOf("grpc.example.com:443")).toBe("grpc.example.com:443");
		expect(hostOf("example.com")).toBe("example.com");
	});
});
