import * as core from "@actions/core";
import { type WatchFor, WatchForError } from "watchfor";
import { checkMonitors, runDiagnostics } from "./check.js";
import {
	ACTION_VERSION,
	createClient,
	dashboardOrigin,
	describeApiError,
	USER_AGENT,
} from "./client.js";
import { type CheckResult, shouldFail, verdictOf } from "./evaluate.js";
import {
	defaultDescription,
	type RunContext,
	readRunContext,
} from "./github.js";
import {
	cutBytes,
	defaultRunId,
	MAX_BODY_BYTES,
	type PingTarget,
	sendPing,
	signalLabel,
	signalUrl,
} from "./heartbeat.js";
import { type Inputs, parseInputs } from "./inputs.js";
import {
	assertWindowId,
	closeMessage,
	closeWindow,
	findLiveWindowByName,
	openWindow,
} from "./maintenance.js";
import { deleteMonitors, upsertMonitor } from "./monitor.js";
import { resolveMonitors } from "./resolve.js";
import { STATE_CLOSE, STATE_WINDOW_ID } from "./state.js";
import { logLine, renderCheckSummary, resultsJson } from "./summary.js";
import { errorMessage } from "./util.js";

const log = {
	info: (m: string) => core.info(m),
	warning: (m: string) => core.warning(m),
};

async function writeSummary(markdown: string): Promise<void> {
	if (!process.env.GITHUB_STEP_SUMMARY) return;
	try {
		await core.summary.addRaw(markdown).write();
	} catch (error) {
		core.warning(`Could not write the job summary: ${errorMessage(error)}`);
	}
}

function utc(iso: string | null | undefined): string {
	if (!iso) return "?";
	return `${iso.replace("T", " ").replace(/:\d{2}(\.\d+)?Z$/, "")} UTC`;
}

async function maintenance(
	client: WatchFor,
	inputs: Inputs,
	ctx: RunContext,
): Promise<void> {
	const monitors = await resolveMonitors(client, inputs.monitors, [], {
		expandTags: false,
	});
	for (const tag of inputs.tags) {
		const page = await client.monitors.list({ tag, limit: 1 });
		if (page.data.length === 0) {
			core.warning(
				`No monitor carries the tag "${tag}" yet. The window still covers monitors that get it while it runs.`,
			);
		}
	}
	const win = await openWindow(
		client,
		{
			monitors,
			tags: inputs.tags,
			name: inputs.name,
			description: inputs.description,
			durationMinutes: inputs.durationMinutes,
			excludeFromUptime: inputs.excludeFromUptime,
		},
		ctx,
	);
	const id = win.id as string;
	const endsAt = new Date(
		Date.parse(win.starts_at as string) + inputs.durationMinutes * 60_000,
	).toISOString();
	core.setOutput("maintenance-id", id);
	core.setOutput("maintenance-ends-at", endsAt);
	if (inputs.command === "maintenance") {
		core.saveState(STATE_WINDOW_ID, id);
		core.saveState(STATE_CLOSE, inputs.close);
	}
	const covers = [
		monitors.length > 0
			? `${monitors.length} monitor${monitors.length === 1 ? "" : "s"}`
			: "",
		inputs.tags.length > 0
			? `tag${inputs.tags.length === 1 ? "" : "s"} ${inputs.tags.join(", ")}`
			: "",
	]
		.filter(Boolean)
		.join(" and ");
	const closing =
		inputs.command === "maintenance"
			? "It closes when this job ends, whatever the outcome."
			: `It ends on its own at ${utc(endsAt)}, or earlier with command: maintenance-end.`;
	core.info(
		`Maintenance window "${win.name}" (${id}) is open for ${covers}; alerts are muted. ${closing}`,
	);
	await writeSummary(
		`### WatchFor maintenance window open\n\n"${win.name}" covers ${covers}, alerts muted until ${utc(endsAt)} at the latest. ${closing} [Maintenance](${dashboardOrigin(inputs.baseUrl)}/dashboard/organization/maintenance)\n`,
	);
}

async function maintenanceEnd(client: WatchFor, inputs: Inputs): Promise<void> {
	let id = inputs.maintenanceId;
	if (id) {
		assertWindowId(id);
	} else {
		const win = await findLiveWindowByName(client, inputs.name);
		if (!win) {
			core.info(
				`No running maintenance window is called "${inputs.name}"; nothing to close.`,
			);
			return;
		}
		id = win.id as string;
	}
	const { outcome, window, detail } = await closeWindow(
		client,
		id,
		inputs.close,
	);
	const message = closeMessage(outcome, id, window?.name, detail);
	if (outcome === "scheduled-later") core.warning(message);
	else core.info(message);
}

async function check(
	client: WatchFor,
	inputs: Inputs,
	ctx: RunContext,
): Promise<void> {
	const results: CheckResult[] = [];
	if (inputs.monitors.length > 0 || inputs.tags.length > 0) {
		const monitors = await resolveMonitors(
			client,
			inputs.monitors,
			inputs.tags,
			{ expandTags: true },
		);
		core.info(`Checking ${monitors.length} monitor(s) now.`);
		results.push(...(await checkMonitors(client, monitors, inputs, log)));
	}
	if (inputs.diagnostics.length > 0) {
		results.push(...(await runDiagnostics(client, inputs, ctx, log)));
	}
	const verdict = verdictOf(results);
	for (const r of results) core.info(logLine(r));
	core.setOutput("result", verdict);
	core.setOutput("results", resultsJson(results));
	core.setOutput(
		"failed",
		String(
			results.filter((r) => r.outcome === "fail" || r.outcome === "error")
				.length,
		),
	);
	await writeSummary(
		renderCheckSummary(results, verdict, {
			failOn: inputs.failOn,
			checkedAt: new Date(),
		}),
	);
	for (const r of results) {
		if (r.outcome === "fail" || r.outcome === "error") {
			core.error(`${r.label}: ${r.detail}`, { title: "WatchFor check" });
		} else if (r.outcome === "warn" || r.outcome === "skip") {
			core.warning(`${r.label}: ${r.detail}`, { title: "WatchFor check" });
		}
	}
	if (shouldFail(results, inputs.failOn)) {
		const bad = results.filter((r) =>
			inputs.failOn === "warning"
				? r.outcome !== "pass"
				: r.outcome === "fail" || r.outcome === "error",
		);
		core.setFailed(
			`WatchFor check ${verdict}: ${bad.length} of ${results.length} did not pass (${bad
				.slice(0, 3)
				.map((r) => r.label)
				.join(", ")}${bad.length > 3 ? ", …" : ""}). See the job summary.`,
		);
	}
}

async function monitor(
	client: WatchFor,
	inputs: Inputs,
	ctx: RunContext,
): Promise<void> {
	const {
		monitor: m,
		created,
		changed,
	} = await upsertMonitor(client, inputs, ctx);
	const url = `${dashboardOrigin(inputs.baseUrl)}/dashboard/organization/monitors/${m.id}`;
	core.setOutput("monitor-id", m.id as string);
	core.setOutput("monitor-url", url);
	core.setOutput("created", String(created));
	if (m.ping_url) core.setOutput("ping-url", m.ping_url);
	const what = created
		? "created"
		: changed.length > 0
			? `updated (${changed.join(", ")})`
			: "already up to date";
	core.info(`Monitor "${m.name}" (${m.id}) ${what}: ${url}`);
	await writeSummary(
		`### WatchFor monitor ${created ? "created" : changed.length > 0 ? "updated" : "unchanged"}\n\n[${m.name}](${url}) — ${m.type} ${m.target ?? ""}\n`,
	);
}

async function monitorDelete(client: WatchFor, inputs: Inputs): Promise<void> {
	const refs = [...(inputs.name ? [inputs.name] : []), ...inputs.monitors];
	const { deleted, missing, kept } = await deleteMonitors(
		client,
		refs,
		inputs.tags,
	);
	for (const m of deleted) core.info(`Deleted monitor "${m.name}" (${m.id}).`);
	for (const ref of missing)
		core.info(`No monitor "${ref}"; nothing to delete.`);
	for (const m of kept) {
		core.warning(
			`Kept monitor "${m.name}" (${m.id}): it does not carry every tag in \`tags\` (${inputs.tags.join(", ")}).`,
		);
	}
	core.setOutput("deleted", String(deleted.length));
	core.setOutput("deleted-ids", deleted.map((m) => m.id).join(","));
}

/**
 * Pings a heartbeat monitor. No API key and no API call: the ping URL is
 * the credential, so it is masked like one and never printed.
 */
async function heartbeat(inputs: Inputs, ctx: RunContext): Promise<void> {
	const signal = inputs.signal;
	if (signal.kind === "none") {
		const message = `No heartbeat ping sent: ${signal.reason}. If no other run pings in time, the monitor reports a missed schedule.`;
		core.info(message);
		await writeSummary(`### WatchFor heartbeat skipped\n\n${message}\n`);
		return;
	}
	const target = inputs.ping as PingTarget;
	const runId = inputs.runId || defaultRunId(ctx.runId, ctx.runAttempt);
	const body = cutBytes(
		inputs.description || defaultDescription(ctx),
		MAX_BODY_BYTES,
	);
	const label = signalLabel(signal);
	const result = await sendPing({
		url: signalUrl(target, signal, runId),
		body,
		userAgent: USER_AGENT,
		log: (m) => core.info(m),
	});
	const rid = runId ? `, run id ${runId}` : "";
	if (result.ok) {
		const tries =
			result.attempts > 1 ? ` after ${result.attempts} attempts` : "";
		core.info(`Heartbeat ping recorded by WatchFor${tries}: ${label}${rid}.`);
		const meaning =
			signal.kind === "start"
				? "The run is open; the finish ping with the same run id measures its duration."
				: signal.kind === "success" ||
						(signal.kind === "exit" && signal.code === 0)
					? "The run checked in and the monitor's schedule starts over."
					: "A failure still counts as a check-in: the monitor reports a failed run, not a missed one.";
		await writeSummary(
			`### WatchFor heartbeat sent\n\nPing: **${label}**${runId ? `, run id \`${runId}\`` : ""}, recorded at ${utc(new Date().toISOString())}. ${meaning}\n`,
		);
		return;
	}
	const message = `Heartbeat ping (${label}) not delivered after ${result.attempts} attempt${result.attempts === 1 ? "" : "s"}: ${result.detail}`;
	await writeSummary(
		`### WatchFor heartbeat not delivered\n\n${message} If no ping arrives in time, the monitor reports a missed schedule.\n`,
	);
	if (inputs.failOn === "never") core.warning(message);
	else core.setFailed(message);
}

export async function run(): Promise<void> {
	// Mask the credentials before anything else can print them.
	const rawKey = core.getInput("api-key");
	if (rawKey) core.setSecret(rawKey.trim());
	const rawPing = core.getInput("ping-url");
	if (rawPing) core.setSecret(rawPing.trim());
	try {
		const inputs = parseInputs((name) => core.getInput(name));
		const ctx = readRunContext();
		if (inputs.command === "heartbeat") {
			if (inputs.ping) core.setSecret(inputs.ping.token);
			core.debug(`watchfor-action ${ACTION_VERSION}, command heartbeat`);
			await heartbeat(inputs, ctx);
			return;
		}
		const client = createClient({
			apiKey: inputs.apiKey,
			baseUrl: inputs.baseUrl,
		});
		core.debug(`watchfor-action ${ACTION_VERSION}, command ${inputs.command}`);
		switch (inputs.command) {
			case "maintenance":
			case "maintenance-start":
				await maintenance(client, inputs, ctx);
				break;
			case "maintenance-end":
				await maintenanceEnd(client, inputs);
				break;
			case "check":
				await check(client, inputs, ctx);
				break;
			case "monitor":
				await monitor(client, inputs, ctx);
				break;
			case "monitor-delete":
				await monitorDelete(client, inputs);
				break;
		}
	} catch (error) {
		core.setFailed(
			error instanceof WatchForError
				? describeApiError(error, "WatchFor API")
				: errorMessage(error),
		);
	}
}
