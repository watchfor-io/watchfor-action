import { describe, expect, it } from "vitest";
import type {
	Check,
	DiagnosticReport,
	DiagnosticRun,
	MonitorDetail,
} from "watchfor";
import {
	type CheckResult,
	evaluateDiagnostic,
	evaluateMonitor,
	evaluateReport,
	shouldFail,
	verdictOf,
} from "../src/evaluate.js";

const okCheck = {
	timestamp: "2026-12-04T20:15:49.000Z",
	success: true,
	status_code: 200,
	duration_ms: 123.4,
	location_name: "Frankfurt, Germany",
} as Check;

function detail(over: Partial<MonitorDetail>): MonitorDetail {
	return {
		id: "m1",
		status: "up",
		status_reason: "ok",
		alerting_state: null,
		current_incident: null,
		...over,
	} as MonitorDetail;
}

describe("evaluateMonitor", () => {
	it("passes a healthy fresh check and says what it measured", () => {
		expect(evaluateMonitor([okCheck], detail({}))).toEqual({
			outcome: "pass",
			detail: "HTTP 200 in 123 ms",
			location: "Frankfurt, Germany",
		});
	});

	it("fails an unreachable target with the probe's error and where", () => {
		const r = evaluateMonitor(
			[
				{
					...okCheck,
					success: false,
					error: "connection refused",
					status_code: 0,
				} as Check,
			],
			detail({ status: "degraded", status_reason: "failed_check" }),
		);
		expect(r.outcome).toBe("fail");
		expect(r.detail).toBe(
			"check failed from Frankfurt, Germany: connection refused",
		);
	});

	it("fails a reachable target that breaks an alert rule (HTTP 500)", () => {
		const r = evaluateMonitor(
			[{ ...okCheck, status_code: 500 } as Check],
			detail({
				status: "degraded",
				status_reason: "confirming",
				alerting_state: {
					alerted: false,
					failing: true,
					recovering: null,
					confirming: {
						count: 1,
						threshold: 3,
						rule: { name: "Status code", severity: "critical", regions: [] },
						last_value: "500",
						last_location: null,
						confirmed_from: [],
					},
				} as MonitorDetail["alerting_state"],
			}),
		);
		expect(r.outcome).toBe("fail");
		expect(r.detail).toBe(
			'HTTP 500 in 123 ms, but rule "Status code" is failing (500)',
		);
	});

	it("only warns for a failing warning-severity rule", () => {
		const r = evaluateMonitor(
			[okCheck],
			detail({
				status: "degraded",
				status_reason: "confirming",
				alerting_state: {
					alerted: false,
					failing: true,
					recovering: null,
					confirming: {
						count: 1,
						threshold: 2,
						rule: { name: "Slow response", severity: "warning", regions: [] },
						last_value: "2400 ms",
						last_location: null,
						confirmed_from: [],
					},
				} as MonitorDetail["alerting_state"],
			}),
		);
		expect(r.outcome).toBe("warn");
	});

	it("warns while an incident from before the deploy is recovering", () => {
		const r = evaluateMonitor(
			[okCheck],
			detail({
				status: "down",
				status_reason: "critical_incident",
				alerting_state: {
					alerted: true,
					failing: false,
					recovering: { count: 1, threshold: 3 },
				} as MonitorDetail["alerting_state"],
			}),
		);
		expect(r.outcome).toBe("warn");
		expect(r.detail).toMatch(/recovering 1\/3/);
	});

	it("fails on an open critical incident", () => {
		const r = evaluateMonitor(
			[okCheck],
			detail({
				status: "down",
				status_reason: "critical_incident",
				current_incident: {
					id: 7,
					severity: "critical",
					status: "firing",
					started_at: "2026-12-04T20:00:00Z",
					message: "Checkout returns 502",
				},
			}),
		);
		expect(r).toMatchObject({ outcome: "fail" });
		expect(r.detail).toMatch(/critical incident is open: Checkout returns 502/);
	});
});

function run(over: Partial<DiagnosticRun>): DiagnosticRun {
	return {
		object: "diagnostic_run",
		tool: "http-headers",
		target: "https://example.com",
		success: true,
		error: null,
		location: {
			name: "Vilnius, Lithuania",
			location_name: "Vilnius, Lithuania",
		},
		duration_ms: 400,
		result: {},
		remaining: 20,
		...over,
	} as DiagnosticRun;
}

const expect200 = {
	expectedStatus: [[200, 399]] as [number, number][],
	minGrade: null,
};

describe("evaluateDiagnostic", () => {
	it("fails an HTTP 500 even though the probe itself succeeded", () => {
		const r = evaluateDiagnostic(
			run({
				result: {
					response: { status_code: 500 },
					metrics: { "http.status_code": 500 },
				},
			}),
			expect200,
		);
		expect(r.outcome).toBe("fail");
		expect(r.detail).toBe("HTTP 500, expected 200-399");
	});

	it("passes a 200 with the time to first byte and grade", () => {
		const r = evaluateDiagnostic(
			run({
				result: {
					response: { status_code: 200 },
					metrics: { "http.time_to_first_byte_seconds": 0.0874 },
				},
				grade: {
					letter: "B",
					label: "Good",
					rubric: "headers-2026.10",
					capped_by: [],
				},
			}),
			expect200,
		);
		expect(r).toMatchObject({
			outcome: "pass",
			detail: "HTTP 200, first byte 87 ms, grade B",
		});
	});

	it("fails below min-grade and lists what caps the grade", () => {
		const r = evaluateDiagnostic(
			run({
				tool: "tls-grade",
				grade: {
					letter: "C",
					label: "Needs attention",
					rubric: "tls-2026.10",
					capped_by: [
						{
							id: "tls.legacy",
							title: "TLS 1.0 enabled",
							cap: "C",
							fix: "Disable TLS 1.0",
						},
					],
				},
			}),
			{ expectedStatus: [[200, 399]], minGrade: "B" },
		);
		expect(r.outcome).toBe("fail");
		expect(r.detail).toBe("grade C, below min-grade B");
		expect(r.notes).toEqual(["max C: TLS 1.0 enabled — Disable TLS 1.0"]);
	});

	it("reports a failed finding with the API's reason", () => {
		const r = evaluateDiagnostic(
			run({
				tool: "dns-lookup",
				success: false,
				error: "No records found (NXDOMAIN)",
			}),
			expect200,
		);
		expect(r).toMatchObject({
			outcome: "fail",
			detail: "No records found (NXDOMAIN)",
		});
	});

	it("warns about a certificate close to expiry", () => {
		const r = evaluateDiagnostic(
			run({
				tool: "ssl-check",
				result: { response: { valid: true, days_until_expiry: 6 } },
			}),
			expect200,
		);
		expect(r).toMatchObject({
			outcome: "warn",
			detail: "certificate expires in 6 days",
		});
	});

	it("summarises DNS answers", () => {
		const r = evaluateDiagnostic(
			run({
				tool: "dns-lookup",
				result: {
					response: {
						query_type: "A",
						records: [{ address: "192.0.2.1" }, { address: "192.0.2.2" }],
					},
				},
			}),
			expect200,
		);
		expect(r.detail).toBe("A: 192.0.2.1, 192.0.2.2");
	});
});

describe("evaluateReport", () => {
	it("maps the verdict and keeps warnings and skipped checks as notes", () => {
		const report = {
			verdict: {
				status: "warnings",
				summary: "Reachable; the certificate expires in 9 days.",
				findings: [
					{
						code: "tls.expiry",
						severity: "warning",
						check: "tls-grade",
						detail: "Expires in 9 days",
					},
					{
						code: "dns.ok",
						severity: "info",
						check: "dns-lookup",
						detail: "Resolves",
					},
				],
			},
			checks: [
				{
					check: "ping",
					label: "Ping",
					status: "skipped",
					reason: "quota_exhausted",
				},
			],
			locations_used: [
				{ name: "Frankfurt, Germany", location_name: "Frankfurt, Germany" },
			],
		} as unknown as DiagnosticReport;
		expect(evaluateReport(report)).toEqual({
			outcome: "warn",
			detail: "Reachable; the certificate expires in 9 days.",
			location: "Frankfurt, Germany",
			notes: ["warning: Expires in 9 days", "Ping skipped (quota_exhausted)"],
		});
	});
});

describe("verdict and fail-on", () => {
	const r = (outcome: CheckResult["outcome"]): CheckResult => ({
		kind: "monitor",
		label: "x",
		target: "",
		outcome,
		detail: "",
	});
	it("fails the job on failures by default, on warnings when asked, never on never", () => {
		expect(verdictOf([r("pass"), r("warn")])).toBe("warning");
		expect(verdictOf([r("pass"), r("error")])).toBe("failed");
		expect(shouldFail([r("pass"), r("warn")], "error")).toBe(false);
		expect(shouldFail([r("pass"), r("skip")], "warning")).toBe(true);
		expect(shouldFail([r("fail")], "never")).toBe(false);
		expect(shouldFail([r("error")], "error")).toBe(true);
	});
});
