import type {
	Check,
	DiagnosticReport,
	DiagnosticRun,
	MonitorDetail,
} from "watchfor";
import type { FailOn, Grade, StatusRange } from "./inputs.js";
import { GRADES } from "./inputs.js";

/**
 * pass  — the check ran and found nothing wrong
 * warn  — it ran and found something worth a look (an expiring
 *         certificate, a warning incident, a monitor still recovering)
 * fail  — it ran and the target is not healthy
 * skip  — it was not checked (a paused monitor)
 * error — it could not run (no result in time, an API refusal)
 */
export type Outcome = "pass" | "warn" | "fail" | "skip" | "error";

export interface CheckResult {
	kind: "monitor" | "diagnostic";
	label: string;
	target: string;
	outcome: Outcome;
	detail: string;
	location?: string | null;
	link?: string | null;
	grade?: string | null;
	/** Extra lines shown under the table (findings, what caps a grade). */
	notes?: string[];
}

export type Verdict = "passed" | "warning" | "failed";

export function verdictOf(results: CheckResult[]): Verdict {
	if (results.some((r) => r.outcome === "fail" || r.outcome === "error")) {
		return "failed";
	}
	if (results.some((r) => r.outcome === "warn" || r.outcome === "skip")) {
		return "warning";
	}
	return "passed";
}

/** Whether the job should fail for these results under `fail-on`. */
export function shouldFail(results: CheckResult[], failOn: FailOn): boolean {
	if (failOn === "never") return false;
	const verdict = verdictOf(results);
	if (verdict === "failed") return true;
	return failOn === "warning" && verdict === "warning";
}

function ms(value: number | null | undefined): string | null {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return null;
	}
	return `${Math.round(value)} ms`;
}

/** "HTTP 200 in 123 ms" / "OK in 40 ms" — what a passing check measured. */
export function describeCheck(check: Check): string {
	const time = ms(check.duration_ms);
	if (typeof check.status_code === "number" && check.status_code > 0) {
		return `HTTP ${check.status_code}${time ? ` in ${time}` : ""}`;
	}
	if (typeof check.ssl_days_until_expiry === "number") {
		return `certificate valid for ${Math.floor(check.ssl_days_until_expiry)} more days`;
	}
	if (typeof check.packet_loss_pct === "number") {
		const rtt = ms(check.rtt_avg_ms);
		return `${check.packet_loss_pct}% packet loss${rtt ? `, ${rtt} average` : ""}`;
	}
	return time ? `answered in ${time}` : "answered";
}

/**
 * Judge a monitor from the check(s) that ran after the deploy and the
 * monitor's state once the alerting engine has seen them. A check that
 * reached the target can still fail a rule (an HTTP 500, a slow answer, a
 * missing keyword): that shows up in the monitor's status, not in the
 * check's `success`, so both are read.
 */
export function evaluateMonitor(
	fresh: Check[],
	detail: MonitorDetail | null,
): Pick<CheckResult, "outcome" | "detail" | "location"> {
	const location = fresh[0]?.location_name ?? null;
	const failed = fresh.filter((c) => c.success === false);
	if (failed.length > 0) {
		const where = failed
			.map((c) => c.location_name)
			.filter(Boolean)
			.join(", ");
		const first = failed[0] as Check;
		return {
			outcome: "fail",
			detail: `check failed${where ? ` from ${where}` : ""}: ${first.error || "no answer"}`,
			location: failed[0]?.location_name ?? location,
		};
	}
	const measured = fresh[0] ? describeCheck(fresh[0]) : "no new check";
	if (!detail) return { outcome: "pass", detail: measured, location };

	const state = detail.alerting_state ?? null;
	const confirming = state?.confirming ?? null;
	const rule = confirming?.rule ?? null;
	if (state?.failing && rule) {
		const value = confirming?.last_value ? ` (${confirming.last_value})` : "";
		return {
			outcome: rule.severity === "warning" ? "warn" : "fail",
			detail: `${measured}, but rule "${rule.name}" is failing${value}`,
			location,
		};
	}
	if (state?.alerted && state.recovering) {
		return {
			outcome: "warn",
			detail: `${measured}; recovering ${state.recovering.count}/${state.recovering.threshold} — the open incident resolves after ${state.recovering.threshold} healthy checks`,
			location,
		};
	}
	const incident = detail.current_incident ?? null;
	switch (detail.status_reason) {
		case "critical_incident":
			return {
				outcome: "fail",
				detail: `${measured}, but a critical incident is open${incident?.message ? `: ${incident.message}` : ""}`,
				location,
			};
		case "warning_incident":
			return {
				outcome: "warn",
				detail: `${measured}; a warning incident is open${incident?.message ? `: ${incident.message}` : ""}`,
				location,
			};
		case "failed_check":
		case "confirming":
			return {
				outcome: "fail",
				detail: `${measured}, but an alert rule is failing on it`,
				location,
			};
		default:
			return { outcome: "pass", detail: measured, location };
	}
}

/** Slugs whose result carries the HTTP status that `expected-status` checks. */
const HTTP_STATUS_SLUGS = new Set(["http-headers", "api-tester"]);

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

export function httpStatusOf(run: DiagnosticRun): number | null {
	const result = asRecord(run.result);
	const response = asRecord(result.response);
	const metrics = asRecord(result.metrics);
	const code = response.status_code ?? metrics["http.status_code"];
	return typeof code === "number" && code > 0 ? code : null;
}

export function inRanges(code: number, ranges: StatusRange[]): boolean {
	return ranges.some(([a, b]) => code >= a && code <= b);
}

export function formatRanges(ranges: StatusRange[]): string {
	return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

export function gradeRank(letter: string): number {
	const i = (GRADES as readonly string[]).indexOf(letter);
	return i === -1 ? GRADES.length : i;
}

export interface DiagnosticExpectations {
	expectedStatus: StatusRange[];
	minGrade: Grade | null;
}

export function evaluateDiagnostic(
	run: DiagnosticRun,
	expect: DiagnosticExpectations,
): Pick<CheckResult, "outcome" | "detail" | "location" | "grade" | "notes"> {
	const location = run.location?.location_name ?? run.location?.name ?? null;
	const grade = run.grade?.letter ?? null;
	const notes: string[] = [];
	for (const cap of run.grade?.capped_by ?? []) {
		notes.push(
			`${cap.cap ? `max ${cap.cap}: ` : ""}${cap.title}${cap.fix ? ` — ${cap.fix}` : ""}`,
		);
	}
	const base = { location, grade, notes };

	if (!run.success) {
		return {
			...base,
			outcome: "fail",
			detail: run.timed_out
				? "no answer within the check's time budget"
				: run.error || "the check failed",
		};
	}

	const status = httpStatusOf(run);
	if (HTTP_STATUS_SLUGS.has(run.tool) && status !== null) {
		if (!inRanges(status, expect.expectedStatus)) {
			return {
				...base,
				outcome: "fail",
				detail: `HTTP ${status}, expected ${formatRanges(expect.expectedStatus)}`,
			};
		}
	}

	if (run.tool === "ssl-check") {
		const response = asRecord(asRecord(run.result).response);
		if (response.valid === false) {
			return {
				...base,
				outcome: "fail",
				detail: "the certificate does not validate",
			};
		}
		const days = response.days_until_expiry;
		if (typeof days === "number" && days < 14) {
			return {
				...base,
				outcome: "warn",
				detail: `certificate expires in ${days} day${days === 1 ? "" : "s"}`,
			};
		}
	}

	if (
		expect.minGrade &&
		grade &&
		gradeRank(grade) > gradeRank(expect.minGrade)
	) {
		return {
			...base,
			outcome: "fail",
			detail: `grade ${grade}, below min-grade ${expect.minGrade}`,
		};
	}

	return { ...base, outcome: "pass", detail: describeDiagnostic(run, status) };
}

export function describeDiagnostic(
	run: DiagnosticRun,
	status: number | null = httpStatusOf(run),
): string {
	const result = asRecord(run.result);
	const response = asRecord(result.response);
	const metrics = asRecord(result.metrics);
	const parts: string[] = [];
	switch (run.tool) {
		case "http-headers":
		case "api-tester": {
			if (status !== null) parts.push(`HTTP ${status}`);
			const ttfb = metrics["http.time_to_first_byte_seconds"];
			if (typeof ttfb === "number") parts.push(`first byte ${ms(ttfb * 1000)}`);
			break;
		}
		case "ssl-check": {
			const days = response.days_until_expiry;
			if (typeof days === "number") parts.push(`valid ${days} more days`);
			if (typeof response.issuer_cn === "string") {
				parts.push(response.issuer_cn);
			}
			break;
		}
		case "dns-lookup": {
			const records = Array.isArray(response.records) ? response.records : [];
			const values = records
				.map((r) => {
					const rec = asRecord(r);
					return rec.address ?? rec.value ?? rec.target ?? rec.host ?? null;
				})
				.filter((v): v is string => typeof v === "string");
			const type =
				typeof response.query_type === "string" ? response.query_type : "";
			parts.push(
				values.length > 0
					? `${type ? `${type}: ` : ""}${values.slice(0, 4).join(", ")}${values.length > 4 ? ` +${values.length - 4}` : ""}`
					: `${type ? `${type} ` : ""}answered`,
			);
			break;
		}
		default:
			break;
	}
	if (run.grade?.letter) parts.push(`grade ${run.grade.letter}`);
	if (parts.length === 0) {
		parts.push(ms(run.duration_ms) ? `OK in ${ms(run.duration_ms)}` : "OK");
	}
	return parts.join(", ");
}

/** The diagnose-target bundle: one verdict over DNS, TLS, HTTP and ping. */
export function evaluateReport(
	report: DiagnosticReport,
): Pick<CheckResult, "outcome" | "detail" | "location" | "notes"> {
	const outcome: Outcome =
		report.verdict.status === "ok"
			? "pass"
			: report.verdict.status === "problems"
				? "fail"
				: "warn";
	const notes = report.verdict.findings
		.filter((f) => f.severity !== "info")
		.map((f) => `${f.severity}: ${f.detail}`);
	const skipped = report.checks
		.filter((c) => c.status === "skipped")
		.map((c) => `${c.label} skipped (${c.reason ?? "unavailable"})`);
	const locations = report.locations_used
		.map((l) => l?.location_name ?? l?.name)
		.filter(Boolean)
		.join(", ");
	return {
		outcome,
		detail: report.verdict.summary,
		location: locations || null,
		notes: [...notes, ...skipped],
	};
}
