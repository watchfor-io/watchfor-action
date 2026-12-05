// End-to-end run of the bundled action (dist/) against a real WatchFor
// organization. It creates a test monitor and maintenance windows tagged
// TEST_TAG and deletes them again; use a test organization.
//
//   WATCHFOR_API_KEY=… [WATCHFOR_BASE_URL=https://watchfor.io] npm run integration
//
// The key is read from the environment and never printed; every log,
// output and summary is scanned for it.
import { strict as assert } from "node:assert";
import { WatchFor } from "watchfor";
import { runStep } from "./run-local.mjs";

const KEY = process.env.WATCHFOR_API_KEY ?? "";
const BASE = process.env.WATCHFOR_BASE_URL ?? "https://watchfor.io";
if (!KEY) {
	console.error(
		"Set WATCHFOR_API_KEY (a read+write key of a test organization).",
	);
	process.exit(2);
}
const TEST_TAG = process.env.TEST_TAG ?? "gha-test-2026-12-04";
const NAME = `${TEST_TAG} preview`;
const wf = new WatchFor({ apiKey: KEY, baseUrl: BASE });
const common = { "api-key": KEY, "base-url": BASE };

let failures = 0;
const leaks = [];

function show(label, step) {
	const lines = (step.main.stdout + step.main.stderr)
		.split("\n")
		.filter(
			(l) => l && !l.startsWith("::add-mask::") && !l.startsWith("::debug::"),
		);
	console.log(
		`\n── ${label} (exit ${step.main.code}${step.post ? `, post exit ${step.post.code}` : ""})`,
	);
	for (const l of lines) console.log(`   ${l}`);
	if (step.post) {
		for (const l of (step.post.stdout + step.post.stderr).split("\n")) {
			if (l && !l.startsWith("::add-mask::")) console.log(`   [post] ${l}`);
		}
	}
	const everything = [
		step.main.stdout.replace(/^::add-mask::.*$/gm, ""),
		step.main.stderr,
		step.post?.stdout.replace(/^::add-mask::.*$/gm, "") ?? "",
		step.post?.stderr ?? "",
		JSON.stringify(step.outputs),
		JSON.stringify(step.state),
		step.summary,
	].join("\n");
	if (everything.includes(KEY)) leaks.push(label);
}

async function scenario(label, fn) {
	try {
		await fn();
		console.log(`   PASS ${label}`);
	} catch (error) {
		failures++;
		console.log(`   FAIL ${label}: ${error.message}`);
	}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let monitorId = "";

await scenario("input error: unknown command", async () => {
	const s = await runStep({ ...common, command: "deploy" });
	show("unknown command", s);
	assert.equal(s.main.code, 1);
	assert.match(s.main.stdout, /::error::command: "deploy" is not a command/);
});

await scenario("refused key reads as a fix, not a stack trace", async () => {
	const s = await runStep({
		"api-key": "wf_live_not_a_real_key_000000000000000000",
		"base-url": BASE,
		command: "check",
		monitors: "x",
	});
	show("bad key", s);
	assert.equal(s.main.code, 1);
	assert.match(s.main.stdout, /API key was refused \(401/);
});

await scenario("monitor: create", async () => {
	const s = await runStep({
		...common,
		command: "monitor",
		name: NAME,
		url: "https://example.com",
		tags: TEST_TAG,
		interval: "60",
		config: '{"notificationGroupIds": []}',
	});
	show("monitor create", s);
	assert.equal(s.main.code, 0);
	assert.equal(s.outputs.created, "true");
	monitorId = s.outputs["monitor-id"];
	assert.match(monitorId, /^[0-9a-f-]{36}$/);
	assert.match(
		s.outputs["monitor-url"],
		/\/dashboard\/organization\/monitors\//,
	);
	const m = await wf.monitors.get(monitorId);
	assert.deepEqual(m.tags, [TEST_TAG]);
	assert.ok((m.locations ?? []).length >= 1);
});

await scenario("monitor: same inputs again → unchanged, no write", async () => {
	const s = await runStep({
		...common,
		command: "monitor",
		name: NAME,
		url: "https://example.com",
		tags: TEST_TAG,
		interval: "60",
	});
	show("monitor again", s);
	assert.equal(s.main.code, 0);
	assert.equal(s.outputs.created, "false");
	assert.equal(s.outputs["monitor-id"], monitorId);
	assert.match(s.main.stdout, /already up to date/);
});

await scenario("monitor: changed target → updated in place", async () => {
	const s = await runStep({
		...common,
		command: "monitor",
		name: NAME,
		url: "https://example.com/",
		tags: TEST_TAG,
	});
	show("monitor update", s);
	assert.equal(s.main.code, 0);
	assert.equal(s.outputs["monitor-id"], monitorId);
	assert.match(s.main.stdout, /updated \(target\)/);
});

await sleep(5_000);

await scenario("check: check now + live checks pass", async () => {
	const s = await runStep({
		...common,
		command: "check",
		monitors: NAME,
		diagnostics: "http-headers, ssl-check, dns-lookup",
		url: "https://example.com",
		timeout: "120",
	});
	show("check pass", s);
	assert.equal(s.main.code, 0, "job should pass");
	assert.equal(s.outputs.result, "passed");
	const results = JSON.parse(s.outputs.results);
	assert.equal(results.length, 4);
	assert.ok(
		results.every((r) => r.outcome === "pass"),
		JSON.stringify(results),
	);
	assert.match(s.summary, /### WatchFor check passed/);
	assert.match(s.summary, /\| Monitor: \[/);
});

await scenario(
	"check again: check-now allowance spent → waits for the scheduled check",
	async () => {
		const s = await runStep({
			...common,
			command: "check",
			monitors: NAME,
			timeout: "150",
		});
		show("check fallback", s);
		assert.equal(s.main.code, 0);
		assert.equal(s.outputs.result, "passed");
	},
);

await scenario(
	"check: HTTP 500 fails the job with a readable summary",
	async () => {
		const s = await runStep({
			...common,
			command: "check",
			diagnostics: "http-headers",
			url: "https://the-internet.herokuapp.com/status_codes/500",
		});
		show("check fail", s);
		assert.equal(s.main.code, 1);
		assert.equal(s.outputs.result, "failed");
		assert.equal(s.outputs.failed, "1");
		assert.match(s.summary, /HTTP 500, expected 200-399/);
		assert.match(s.main.stdout, /::error title=WatchFor check::/);
	},
);

await scenario("check: fail-on never reports without failing", async () => {
	const s = await runStep({
		...common,
		command: "check",
		diagnostics: "http-headers",
		url: "https://the-internet.herokuapp.com/status_codes/500",
		"fail-on": "never",
	});
	show("check fail-on never", s);
	assert.equal(s.main.code, 0);
	assert.equal(s.outputs.result, "failed");
});

await scenario(
	"maintenance: opened, then closed by the post step",
	async () => {
		const s = await runStep(
			{
				...common,
				command: "maintenance",
				tags: TEST_TAG,
				name: `${TEST_TAG} deploy`,
				duration: "15m",
			},
			{ withPost: true },
		);
		show("maintenance + post", s);
		assert.equal(s.main.code, 0);
		assert.equal(s.post?.code, 0);
		const id = s.outputs["maintenance-id"];
		assert.match(id, /^[0-9a-f-]{36}$/);
		assert.equal(s.state["maintenance-id"], id);
		assert.match(
			s.post.stdout,
			/Maintenance window .* (removed|switched off|deleted)/,
		);
		const left = await wf.maintenanceWindows
			.get(id)
			.catch((e) => (e.status === 404 ? null : Promise.reject(e)));
		assert.ok(
			left === null || left.state === "ended" || left.state === "disabled",
			`window still ${left?.state}`,
		);
	},
);

await scenario(
	"maintenance-start → active → maintenance-end keeps it on record",
	async () => {
		const start = await runStep({
			...common,
			command: "maintenance-start",
			monitors: monitorId,
			duration: "20m",
		});
		show("maintenance-start", start);
		assert.equal(start.main.code, 0);
		const id = start.outputs["maintenance-id"];
		assert.deepEqual(
			start.state,
			{},
			"maintenance-start saves no state for a post step",
		);
		// The minute sweeper activates it; the monitor then reads maintenance.
		let active = false;
		for (let i = 0; i < 12 && !active; i++) {
			await sleep(10_000);
			active = (await wf.maintenanceWindows.get(id)).state === "active";
		}
		assert.ok(active, "window never became active");
		assert.equal((await wf.monitors.get(monitorId)).maintenance, true);
		const end = await runStep({
			...common,
			command: "maintenance-end",
			"maintenance-id": id,
		});
		show("maintenance-end", end);
		assert.equal(end.main.code, 0);
		assert.match(
			end.main.stdout,
			/switched off; alerts resume within a minute/,
		);
		// A window switched off while running reads "active" until the next
		// minute's sweep lifts its silences.
		let state = "";
		for (let i = 0; i < 10 && state !== "disabled"; i++) {
			await sleep(10_000);
			state = (await wf.maintenanceWindows.get(id)).state;
		}
		assert.equal(state, "disabled");
		assert.equal((await wf.monitors.get(monitorId)).maintenance, false);
		const again = await runStep({
			...common,
			command: "maintenance-end",
			"maintenance-id": id,
		});
		show("maintenance-end again", again);
		assert.equal(again.main.code, 0);
		assert.match(again.main.stdout, /already ended; nothing to do/);
		// Leave nothing behind in the test organization.
		await wf.maintenanceWindows.delete(id);
	},
);

await scenario("monitor-delete: tag guard, delete, delete again", async () => {
	const guarded = await runStep({
		...common,
		command: "monitor-delete",
		name: NAME,
		tags: "not-this-tag",
	});
	show("monitor-delete wrong tag", guarded);
	assert.equal(guarded.main.code, 0);
	assert.equal(guarded.outputs.deleted, "0");
	const s = await runStep({
		...common,
		command: "monitor-delete",
		name: NAME,
		tags: TEST_TAG,
	});
	show("monitor-delete", s);
	assert.equal(s.main.code, 0);
	assert.equal(s.outputs.deleted, "1");
	assert.equal(s.outputs["deleted-ids"], monitorId);
	const again = await runStep({
		...common,
		command: "monitor-delete",
		name: NAME,
		tags: TEST_TAG,
	});
	show("monitor-delete again", again);
	assert.equal(again.main.code, 0);
	assert.equal(again.outputs.deleted, "0");
});

await scenario(
	"heartbeat: monitor step → start and finish pings pair, no API key",
	async () => {
		const created = await runStep({
			...common,
			command: "monitor",
			type: "heartbeat",
			name: `${TEST_TAG} heartbeat`,
			tags: TEST_TAG,
			config:
				'{"scheduleMode": "period", "periodSeconds": 3600, "graceSeconds": 600, "notificationGroupIds": []}',
		});
		show("heartbeat monitor", created);
		assert.equal(created.main.code, 0);
		const pingUrl = created.outputs["ping-url"];
		const id = created.outputs["monitor-id"];
		assert.match(pingUrl, /^https:\/\/.+\/p\/[0-9a-f-]{36}$/);
		const token = pingUrl.split("/p/")[1];
		const rid = `${TEST_TAG}-${Date.now()}`;
		for (const status of ["start", "success", "failure"]) {
			const s = await runStep({
				command: "heartbeat",
				"base-url": BASE,
				"ping-url": pingUrl,
				status,
				...(status === "failure" ? {} : { "run-id": rid }),
			});
			show(`heartbeat ${status}`, s);
			assert.equal(s.main.code, 0);
			assert.match(s.main.stdout, /Heartbeat ping recorded by WatchFor/);
			assert.match(s.main.stdout, new RegExp(`::add-mask::${token}`));
			const visible = s.main.stdout.replace(/^::add-mask::.*$/gm, "");
			assert.ok(!visible.includes(token), "the token was printed");
			assert.ok(!s.summary.includes(token), "the token is in the summary");
			await sleep(2_000);
		}
		let events = [];
		for (let i = 0; i < 10 && events.length < 3; i++) {
			await sleep(3_000);
			const page = await wf.monitors.checks(id, { hours: 1, limit: 10 });
			events = page.data.map((c) => `${c.event}:${c.run_id}`);
		}
		assert.ok(events.includes(`start:${rid}`), events.join(", "));
		assert.ok(events.includes(`finish:${rid}`), events.join(", "));
		assert.ok(
			events.some((e) => e.startsWith("fail:")),
			events.join(", "),
		);
		await wf.monitors.delete(id);
	},
);

// Clean up anything a failed scenario left behind.
for await (const m of wf.monitors.iterate({ tag: TEST_TAG })) {
	console.log(`cleanup: deleting leftover monitor ${m.id}`);
	await wf.monitors.delete(m.id);
}
for await (const w of wf.maintenanceWindows.iterate({ limit: 100 })) {
	// This run's windows: its tag, its names, or the default name the
	// harness's fake GITHUB_REPOSITORY gives. Ended windows are history.
	const ours =
		w.name?.startsWith(TEST_TAG) ||
		w.name?.startsWith("Deploy watchfor-io/watchfor-action@1111111") ||
		(w.monitor_tags ?? []).includes(TEST_TAG);
	if (ours && w.state !== "ended") {
		console.log(`cleanup: deleting leftover window ${w.id}`);
		await wf.maintenanceWindows.delete(w.id);
	}
}

if (leaks.length > 0) {
	failures++;
	console.log(`\nFAIL the API key appeared in: ${leaks.join(", ")}`);
} else {
	console.log("\nThe API key appeared in no log, output, state or summary.");
}
console.log(
	failures === 0
		? "\nAll integration scenarios passed."
		: `\n${failures} scenario(s) failed.`,
);
process.exit(failures === 0 ? 0 : 1);
