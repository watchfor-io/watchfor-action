import type { CheckResult, Outcome, Verdict } from "./evaluate.js";

const OUTCOME_LABEL: Record<Outcome, string> = {
	pass: "Passed",
	warn: "Warning",
	fail: "Failed",
	skip: "Skipped",
	error: "Error",
};

const VERDICT_LABEL: Record<Verdict, string> = {
	passed: "passed",
	warning: "passed with warnings",
	failed: "failed",
};

/** Escapes text for one Markdown table cell. */
export function cell(value: string | null | undefined): string {
	return (value ?? "")
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/\r?\n/g, " ")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.trim();
}

function linked(text: string, url: string | null | undefined): string {
	const label = cell(text);
	if (!url || !/^https:\/\//.test(url)) return label;
	return `[${label.replace(/[[\]]/g, "\\$&")}](${url.replace(/\)/g, "%29")})`;
}

/** The job summary for a check: a verdict line, one row per check, then
 *  the findings worth reading for anything that did not pass. */
export function renderCheckSummary(
	results: CheckResult[],
	verdict: Verdict,
	opts: { failOn: string; checkedAt: Date },
): string {
	const counts = (["pass", "warn", "fail", "skip", "error"] as Outcome[])
		.map((o) => [o, results.filter((r) => r.outcome === o).length] as const)
		.filter(([, n]) => n > 0)
		.map(([o, n]) => `${n} ${OUTCOME_LABEL[o].toLowerCase()}`)
		.join(", ");
	const lines: string[] = [];
	lines.push(`### WatchFor check ${VERDICT_LABEL[verdict]}`);
	lines.push("");
	lines.push(
		`${results.length} check${results.length === 1 ? "" : "s"}: ${counts || "none"}. The job fails on: ${opts.failOn === "never" ? "nothing (fail-on: never)" : opts.failOn === "warning" ? "failures and warnings" : "failures"}.`,
	);
	lines.push("");
	lines.push("| Check | Target | Result | Details | Location |");
	lines.push("| --- | --- | --- | --- | --- |");
	for (const r of results) {
		const kind = r.kind === "monitor" ? "Monitor" : "Live check";
		lines.push(
			`| ${kind}: ${linked(r.label, r.link)} | ${cell(r.target)} | ${OUTCOME_LABEL[r.outcome]} | ${cell(r.detail)} | ${cell(r.location)} |`,
		);
	}
	const withNotes = results.filter(
		(r) => r.outcome !== "pass" && (r.notes?.length ?? 0) > 0,
	);
	for (const r of withNotes) {
		lines.push("");
		lines.push(`**${cell(r.label)}**`);
		lines.push("");
		for (const note of (r.notes ?? []).slice(0, 10)) {
			lines.push(`- ${cell(note)}`);
		}
	}
	lines.push("");
	lines.push(
		`<sub>Checked by [WatchFor](https://watchfor.io) at ${opts.checkedAt.toISOString().replace(/\.\d{3}Z$/, "Z")}.</sub>`,
	);
	return `${lines.join("\n")}\n`;
}

/** One plain line per result, for the log. */
export function logLine(r: CheckResult): string {
	const where = r.location ? ` [${r.location}]` : "";
	return `${OUTCOME_LABEL[r.outcome].padEnd(7)} ${r.label} — ${r.detail}${where}`;
}

/** Results as the `results` output: stable keys, no links to secrets. */
export function resultsJson(results: CheckResult[]): string {
	return JSON.stringify(
		results.map((r) => ({
			kind: r.kind,
			name: r.label,
			target: r.target,
			outcome: r.outcome,
			detail: r.detail,
			location: r.location ?? null,
			grade: r.grade ?? null,
			url: r.link ?? null,
		})),
	);
}
