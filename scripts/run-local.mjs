// Runs the bundled action the way a GitHub runner does: inputs as
// INPUT_<NAME> variables, outputs/state/summary through the files named by
// GITHUB_OUTPUT, GITHUB_STATE and GITHUB_STEP_SUMMARY, and the post step
// with the saved state as STATE_<name>. Used by scripts/integration.mjs.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Parses the runner's file-command format (name=value or heredoc). */
export function parseFileCommands(text) {
	const out = {};
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heredoc = /^([^=<]+)<<(.+)$/.exec(line);
		if (heredoc) {
			const [, name, delimiter] = heredoc;
			const value = [];
			for (i++; i < lines.length && lines[i] !== delimiter; i++)
				value.push(lines[i]);
			out[name] = value.join("\n");
		} else if (line.includes("=")) {
			const at = line.indexOf("=");
			out[line.slice(0, at)] = line.slice(at + 1);
		}
	}
	return out;
}

function inputEnv(inputs) {
	const env = {};
	for (const [name, value] of Object.entries(inputs)) {
		env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] = String(value);
	}
	return env;
}

function exec(entry, env) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [join(root, "dist", entry)], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

const GITHUB_ENV = {
	GITHUB_REPOSITORY: "watchfor-io/watchfor-action",
	GITHUB_SHA: "1111111111111111111111111111111111111111",
	GITHUB_REF_NAME: "main",
	GITHUB_WORKFLOW: "integration",
	GITHUB_RUN_ID: "1",
	GITHUB_RUN_ATTEMPT: "1",
	GITHUB_RUN_NUMBER: "1",
	GITHUB_SERVER_URL: "https://github.com",
};

/**
 * One step: main, then (when `withPost`) the post step with the state the
 * main step saved — the post runs whatever the main step's exit code was,
 * like `post-if: always()`.
 */
export async function runStep(inputs, { withPost = false } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "watchfor-action-"));
	const files = {
		GITHUB_OUTPUT: join(dir, "output"),
		GITHUB_STATE: join(dir, "state"),
		GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
	};
	for (const f of Object.values(files)) writeFileSync(f, "");
	const base = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		RUNNER_TEMP: dir,
		...GITHUB_ENV,
		...files,
		...inputEnv(inputs),
	};
	const main = await exec("index.js", base);
	const outputs = parseFileCommands(readFileSync(files.GITHUB_OUTPUT, "utf8"));
	const state = parseFileCommands(readFileSync(files.GITHUB_STATE, "utf8"));
	const summary = readFileSync(files.GITHUB_STEP_SUMMARY, "utf8");
	let post = null;
	if (withPost) {
		const stateEnv = {};
		for (const [k, v] of Object.entries(state)) stateEnv[`STATE_${k}`] = v;
		post = await exec("post.js", { ...base, ...stateEnv });
	}
	return { main, post, outputs, state, summary };
}
