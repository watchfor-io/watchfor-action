import { createHash, randomUUID } from "node:crypto";
import { truncate } from "./util.js";

/** The parts of the GitHub Actions environment the action uses. */
export interface RunContext {
	repository: string;
	sha: string;
	refName: string;
	workflow: string;
	runId: string;
	runAttempt: string;
	runNumber: string;
	serverUrl: string;
	/** Random per step process; scopes idempotency keys. */
	processId: string;
}

export function readRunContext(
	env: NodeJS.ProcessEnv = process.env,
): RunContext {
	return {
		repository: env.GITHUB_REPOSITORY ?? "",
		sha: env.GITHUB_SHA ?? "",
		refName: env.GITHUB_REF_NAME ?? "",
		workflow: env.GITHUB_WORKFLOW ?? "",
		runId: env.GITHUB_RUN_ID ?? "",
		runAttempt: env.GITHUB_RUN_ATTEMPT ?? "1",
		runNumber: env.GITHUB_RUN_NUMBER ?? "",
		serverUrl: env.GITHUB_SERVER_URL ?? "https://github.com",
		processId: randomUUID(),
	};
}

export function runUrl(ctx: RunContext): string | null {
	if (!ctx.repository || !ctx.runId) return null;
	return `${ctx.serverUrl}/${ctx.repository}/actions/runs/${ctx.runId}`;
}

/** Default maintenance window name: "Deploy owner/repo@abc1234". */
export function defaultWindowName(ctx: RunContext): string {
	const repo = ctx.repository || "deploy";
	const sha = ctx.sha ? `@${ctx.sha.slice(0, 7)}` : "";
	return truncate(`Deploy ${repo}${sha}`, 100);
}

/** Default description: where the change came from, with a link back. */
export function defaultDescription(ctx: RunContext): string {
	const parts: string[] = [];
	if (ctx.workflow) {
		parts.push(
			`GitHub Actions: ${ctx.workflow}${ctx.runNumber ? ` #${ctx.runNumber}` : ""}`,
		);
	} else {
		parts.push("GitHub Actions");
	}
	if (ctx.refName) parts.push(`ref ${ctx.refName}`);
	if (ctx.sha) parts.push(`commit ${ctx.sha.slice(0, 7)}`);
	const url = runUrl(ctx);
	return `${parts.join(", ")}${url ? ` — ${url}` : ""}`;
}

/**
 * Idempotency key for one write of this step. The API replays the first
 * answer for the same key and body for 24 hours, so a request the client
 * retries after a timeout or a 5xx never creates a second window or
 * monitor. The key is unique per step process: matrix legs, re-runs and a
 * reopened pull request never get another step's answer back.
 */
export function idempotencyKey(
	ctx: RunContext,
	purpose: string,
	...parts: string[]
): string {
	const digest = createHash("sha256")
		.update([ctx.processId, purpose, ...parts].join("\u0000"))
		.digest("hex")
		.slice(0, 40);
	return `watchfor-action:${purpose}:${digest}`;
}
