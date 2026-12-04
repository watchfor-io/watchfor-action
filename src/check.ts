import type {
	Check,
	DiagnosticCatalogEntry,
	MonitorDetail,
	WatchFor,
} from "watchfor";
import { dashboardOrigin, describeApiError, isApiError } from "./client.js";
import {
	type CheckResult,
	evaluateDiagnostic,
	evaluateMonitor,
	evaluateReport,
} from "./evaluate.js";
import { idempotencyKey, type RunContext } from "./github.js";
import type { Inputs } from "./inputs.js";
import type { MonitorRef } from "./resolve.js";
import { hostOf, InputError, sleep } from "./util.js";

export interface Clock {
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}

export const realClock: Clock = { now: () => Date.now(), sleep };

export interface Logger {
	info: (message: string) => void;
	warning: (message: string) => void;
}

/** After a fresh check lands, the alerting engine needs a moment to
 *  evaluate it before the monitor's status reflects it. */
const SETTLE_MS = 3_000;
const MIN_POLL_MS = 4_000;
/** More monitors than this in one step is a sign the selection is off. */
export const MAX_MONITORS = 25;

interface Pending {
	monitor: MonitorRef;
	/** Checks at or after this time (ms) count as "after the deploy". */
	since: number;
	/** Why a scheduled check is awaited instead of a check-now. */
	fallback: string | null;
	landedAt: number | null;
	fresh: Check[];
	result: CheckResult | null;
}

/**
 * Check now on every monitor, then wait for a check that ran after this
 * moment and judge it. When the plan's check-now allowance for a monitor
 * is spent, the next scheduled check is awaited instead (it comes every
 * `interval` seconds anyway), so a second deploy within the hour is still
 * verified rather than skipped.
 */
export async function checkMonitors(
	client: WatchFor,
	monitors: MonitorRef[],
	inputs: Pick<Inputs, "timeoutSeconds" | "baseUrl">,
	log: Logger,
	clock: Clock = realClock,
): Promise<CheckResult[]> {
	if (monitors.length > MAX_MONITORS) {
		throw new InputError(
			`check: ${monitors.length} monitors selected; one step checks at most ${MAX_MONITORS}. Narrow monitors/tags or split the step.`,
		);
	}
	const origin = dashboardOrigin(inputs.baseUrl);
	const deadline = clock.now() + inputs.timeoutSeconds * 1000;
	const items: Pending[] = [];
	const done: CheckResult[] = [];

	const resultFor = (
		m: MonitorRef,
		r: Omit<CheckResult, "kind" | "label" | "target" | "link">,
	): CheckResult => ({
		kind: "monitor",
		label: m.name ?? (m.id as string),
		target: m.target ?? "",
		link: `${origin}/dashboard/organization/monitors/${m.id}`,
		...r,
	});

	for (const m of monitors) {
		if (m.status === "paused") {
			done.push(
				resultFor(m, {
					outcome: "skip",
					detail: "paused; resume it to check it",
				}),
			);
			continue;
		}
		if (m.type === "heartbeat") {
			// Heartbeats are pinged by your job; there is nothing to run.
			done.push(await judgeCurrentState(client, m, resultFor));
			continue;
		}
		// Check timestamps are whole seconds; allow one more for clock skew.
		const since = Math.floor(clock.now() / 1000) * 1000 - 1000;
		const item: Pending = {
			monitor: m,
			since,
			fallback: null,
			landedAt: null,
			fresh: [],
			result: null,
		};
		try {
			await client.monitors.checkNow(m.id as string);
			log.info(`Check now dispatched: ${m.name}`);
		} catch (error) {
			if (isApiError(error, 429, "rate_limited")) {
				item.fallback = error.message;
				log.info(
					`${m.name}: ${error.message}. Waiting for its next scheduled check instead.`,
				);
			} else {
				item.result = resultFor(m, {
					outcome: "error",
					detail: describeApiError(error, "check now"),
				});
			}
		}
		items.push(item);
	}

	let pending = items.filter((i) => !i.result);
	// A check takes a few seconds at least; don't spend a read on nothing.
	if (pending.length > 0) await clock.sleep(MIN_POLL_MS);
	while (pending.length > 0) {
		for (const item of pending) {
			if (item.landedAt === null) {
				try {
					const page = await client.monitors.checks(item.monitor.id as string, {
						hours: 1,
						limit: 20,
					});
					const fresh = page.data.filter(
						(c) => Date.parse(c.timestamp ?? "") >= item.since,
					);
					if (fresh.length > 0) {
						item.fresh = fresh;
						item.landedAt = clock.now();
					}
				} catch (error) {
					// Already retried by the client; try again next round.
					log.warning(
						describeApiError(error, `Reading ${item.monitor.name}'s checks`),
					);
				}
			}
			if (item.landedAt !== null && clock.now() - item.landedAt >= SETTLE_MS) {
				let detail: MonitorDetail | null = null;
				try {
					detail = await client.monitors.get(item.monitor.id as string);
				} catch (error) {
					log.warning(
						describeApiError(error, `Reading ${item.monitor.name}'s status`),
					);
				}
				item.result = resultFor(
					item.monitor,
					evaluateMonitor(item.fresh, detail),
				);
			}
		}
		pending = items.filter((i) => !i.result);
		if (pending.length === 0) break;
		if (clock.now() >= deadline) {
			for (const item of pending) {
				item.result = resultFor(item.monitor, {
					outcome: "error",
					detail: item.fallback
						? `no scheduled check within ${inputs.timeoutSeconds} s (${item.fallback})`
						: `no check result within ${inputs.timeoutSeconds} s`,
				});
			}
			break;
		}
		// Stay well inside the API's per-minute budget: one read per
		// waiting monitor per round, rounds slower as more monitors wait.
		const unlanded = pending.filter((i) => i.landedAt === null).length;
		const wait =
			unlanded === 0 ? SETTLE_MS : Math.max(MIN_POLL_MS, unlanded * 2_000);
		await clock.sleep(Math.min(wait, Math.max(0, deadline - clock.now())));
	}
	return [...done, ...items.map((i) => i.result as CheckResult)];
}

async function judgeCurrentState(
	client: WatchFor,
	m: MonitorRef,
	resultFor: (
		m: MonitorRef,
		r: Omit<CheckResult, "kind" | "label" | "target" | "link">,
	) => CheckResult,
): Promise<CheckResult> {
	try {
		const detail = await client.monitors.get(m.id as string);
		const judged = evaluateMonitor([], detail);
		return resultFor(m, {
			...judged,
			detail: judged.detail.replace(
				/^no new check/,
				`heartbeat ${detail.status ?? "unknown"}`,
			),
		});
	} catch (error) {
		return resultFor(m, {
			outcome: "error",
			detail: describeApiError(error, "reading its status"),
		});
	}
}

const BUNDLE_SLUGS = new Set(["diagnose-target", "diagnose"]);

/** The target a diagnostic expects: a hostname for DNS/TLS/ping-style
 *  checks, the URL as given for HTTP-style ones. */
export function targetFor(
	entry: DiagnosticCatalogEntry | undefined,
	url: string,
): string {
	if (!entry) return url;
	const field = entry.target?.field;
	if (field === "domain" || field === "host") return hostOf(url);
	if (field === "target" && !/url/i.test(entry.target?.description ?? "")) {
		return hostOf(url);
	}
	return url;
}

export async function runDiagnostics(
	client: WatchFor,
	inputs: Pick<
		Inputs,
		"diagnostics" | "url" | "diagnosticOptions" | "expectedStatus" | "minGrade"
	>,
	ctx: RunContext,
	log: Logger,
): Promise<CheckResult[]> {
	const results: CheckResult[] = [];
	const wanted = inputs.diagnostics;
	const needsCatalog = wanted.some((s) => !BUNDLE_SLUGS.has(s));
	let catalog: DiagnosticCatalogEntry[] = [];
	if (needsCatalog) {
		try {
			catalog = (await client.diagnostics.list()).data ?? [];
		} catch (error) {
			throw new Error(
				describeApiError(error, "Reading the diagnostics catalog"),
			);
		}
	}
	for (const slug of wanted) {
		if (BUNDLE_SLUGS.has(slug)) {
			results.push(await runBundle(client, inputs.url, ctx, log));
			continue;
		}
		const entry = catalog.find(
			(e) => e.slug === slug || (e.aliases ?? []).includes(slug),
		);
		if (!entry) {
			throw new InputError(
				`diagnostics: "${slug}" is not a live check. Available: ${catalog.map((e) => e.slug).join(", ")}, diagnose-target.`,
			);
		}
		const target = targetFor(entry, inputs.url);
		const options =
			inputs.diagnosticOptions[slug] ??
			inputs.diagnosticOptions[entry.slug as string] ??
			undefined;
		const label = entry.label ?? (entry.slug as string);
		try {
			const run = await client.diagnostics.run(
				entry.slug as string,
				{ target, ...(options ? { options } : {}) },
				idempotencyKey(ctx, "diagnostic", entry.slug as string, target),
			);
			const judged = evaluateDiagnostic(run, inputs);
			log.info(`${label} → ${judged.outcome}: ${judged.detail}`);
			if (typeof run.remaining === "number" && run.remaining <= 2) {
				log.warning(
					`${label}: ${run.remaining} run${run.remaining === 1 ? "" : "s"} left this hour on your plan.`,
				);
			}
			results.push({ kind: "diagnostic", label, target, ...judged });
		} catch (error) {
			results.push({
				kind: "diagnostic",
				label,
				target,
				outcome: "error",
				detail: describeApiError(error, "could not run"),
			});
		}
	}
	return results;
}

async function runBundle(
	client: WatchFor,
	url: string,
	ctx: RunContext,
	log: Logger,
): Promise<CheckResult> {
	const label = "Diagnose target";
	try {
		const report = await client.diagnostics.diagnoseTarget(
			{ target: url },
			idempotencyKey(ctx, "diagnose-target", url),
		);
		const judged = evaluateReport(report);
		log.info(`${label} → ${judged.outcome}: ${judged.detail}`);
		return { kind: "diagnostic", label, target: url, ...judged };
	} catch (error) {
		return {
			kind: "diagnostic",
			label,
			target: url,
			outcome: "error",
			detail: describeApiError(error, "could not run"),
		};
	}
}
