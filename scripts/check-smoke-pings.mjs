// The CI smoke job's heartbeat steps, as the mock ingest saw them
// (scripts/mock-ingest.mjs). Run after the steps:
//
//   node scripts/check-smoke-pings.mjs <dir> <token> <flaky-token>
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, token, flaky] = process.argv.slice(2);
if (!dir || !token || !flaky) {
	console.error(
		"usage: node scripts/check-smoke-pings.mjs <dir> <token> <flaky-token>",
	);
	process.exit(2);
}
const pings = readFileSync(join(dir, "pings.jsonl"), "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line));
for (const p of pings) {
	console.log(
		`${p.status} ${p.method} ${p.token === token ? "<token>" : p.token === flaky ? "<flaky>" : "?"}${p.signal ? `/${p.signal}` : ""} rid=${p.rid ?? ""}`,
	);
}

const runRid = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
const runUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;

// start, failure, success on the token; 503 then 200 on the flaky one;
// nothing for the cancelled step.
assert.equal(pings.length, 5, "expected 5 requests");
const [start, failure, success, flaky1, flaky2] = pings;

for (const p of pings) {
	assert.equal(p.method, "POST");
	assert.match(p.userAgent, /^watchfor-action\/\d+\.\d+\.\d+/);
	assert.equal(p.contentType, "text/plain; charset=utf-8");
}

assert.equal(start.token, token);
assert.equal(start.signal, "start");
assert.equal(start.rid, runRid, "the default run id is the run and attempt");
assert.ok(start.body.includes(runUrl), "the body links back to the run");

assert.equal(failure.signal, "fail", "status: failure → /fail");
assert.equal(failure.rid, "smoke-custom-rid");
assert.equal(failure.body, "custom ping body");

assert.equal(success.signal, null, "status: success → /p/<token>");
assert.equal(success.rid, runRid);

assert.equal(flaky1.token, flaky);
assert.equal(flaky1.status, 503);
assert.equal(flaky2.token, flaky);
assert.equal(flaky2.status, 200, "the 503 was retried");
assert.equal(flaky2.signal, "137");

console.log(`All ${pings.length} pings arrived as expected.`);
