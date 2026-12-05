// A stand-in for WatchFor's ping endpoint, for the CI smoke job: answers
// /p/<token>[/signal] with 200 "OK" and appends every request it gets to
// <dir>/pings.jsonl. A token that starts with "f1aky" answers its first
// request with 503 + Retry-After: 1, so the job sees a retry on a real
// runner. Listens on 127.0.0.1 on a free port and writes it to <dir>/port.
//
//   node scripts/mock-ingest.mjs <dir>
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) {
	console.error("usage: node scripts/mock-ingest.mjs <dir>");
	process.exit(2);
}
mkdirSync(dir, { recursive: true });
const log = join(dir, "pings.jsonl");
const failedOnce = new Set();

const server = createServer((req, res) => {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		const m = /^\/p\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
		const token = m?.[1] ?? "";
		let status = m ? 200 : 404;
		if (m && token.startsWith("f1aky") && !failedOnce.has(token)) {
			failedOnce.add(token);
			status = 503;
		}
		appendFileSync(
			log,
			`${JSON.stringify({
				method: req.method,
				token,
				signal: m?.[2] ?? null,
				rid: url.searchParams.get("rid"),
				userAgent: req.headers["user-agent"] ?? "",
				contentType: req.headers["content-type"] ?? "",
				body: Buffer.concat(chunks).toString("utf8"),
				status,
			})}\n`,
		);
		if (status === 503) res.setHeader("Retry-After", "1");
		res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
		res.end(status === 200 ? "OK" : "not ok");
	});
});

server.listen(0, "127.0.0.1", () => {
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	writeFileSync(join(dir, "port"), String(port));
	console.log(`mock ingest on http://127.0.0.1:${port}, log ${log}`);
});
