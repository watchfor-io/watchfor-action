import { describe, expect, it } from "vitest";
import { ACTION_VERSION, createClient } from "../src/client.js";
import {
	buildWindowBody,
	closeMessage,
	closeWindow,
	findLiveWindowByName,
	openWindow,
	START_LEAD_MS,
} from "../src/maintenance.js";
import type { MonitorRef } from "../src/resolve.js";
import { apiError, ctx, fakeApi, list } from "./helpers.js";

const ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const shop = {
	id: "11111111-2222-4333-8444-555555555555",
	name: "Shop",
} as MonitorRef;
const now = new Date("2026-12-04T20:00:00.000Z");

function windowRow(over: Record<string, unknown> = {}) {
	return {
		id: ID,
		object: "maintenance_window",
		name: "Deploy acme/shop@0123456",
		starts_at: "2026-12-04T20:00:10.000Z",
		duration_minutes: 30,
		state: "active",
		...over,
	};
}

describe("buildWindowBody", () => {
	it("starts just ahead of now so the API arms it at once, and names the deploy", () => {
		const body = buildWindowBody(
			{
				monitors: [shop],
				tags: ["prod"],
				name: "",
				description: "",
				durationMinutes: 45,
				excludeFromUptime: false,
				now,
			},
			ctx,
		);
		expect(body).toEqual({
			name: "Deploy acme/shop@0123456",
			description:
				"GitHub Actions: Deploy #17, ref main, commit 0123456 — https://github.com/acme/shop/actions/runs/4242",
			startsAt: new Date(now.getTime() + START_LEAD_MS).toISOString(),
			durationMinutes: 45,
			monitorIds: [shop.id],
			monitorTags: ["prod"],
			recurrence: "once",
			suppressAlerts: true,
			markMaintenance: true,
			excludeFromSla: false,
		});
	});

	it("keeps names and descriptions inside the API's limits", () => {
		const body = buildWindowBody(
			{
				monitors: [],
				tags: ["prod"],
				name: "n".repeat(150),
				description: "d".repeat(1200),
				durationMinutes: 30,
				excludeFromUptime: true,
				now,
			},
			ctx,
		);
		expect(body.name).toHaveLength(100);
		expect(body.description).toHaveLength(1000);
	});
});

describe("openWindow", () => {
	it("creates the window with an idempotency key and waits for its start", async () => {
		const api = fakeApi({
			"POST /maintenance-windows": {
				status: 201,
				body: windowRow({ state: "upcoming" }),
			},
		});
		const waits: number[] = [];
		const win = await openWindow(
			api.client,
			{
				monitors: [shop],
				tags: [],
				name: "",
				description: "",
				durationMinutes: 30,
				excludeFromUptime: true,
			},
			ctx,
			async (ms) => {
				waits.push(ms);
			},
		);
		expect(win.id).toBe(ID);
		const call = api.calls[0];
		expect(call?.headers.get("Idempotency-Key")).toMatch(
			/^watchfor-action:maintenance:[0-9a-f]{40}$/,
		);
		expect(call?.headers.get("Authorization")).toBe(
			"Bearer wf_live_test_secret_key",
		);
		expect(call?.headers.get("User-Agent")).toMatch(
			new RegExp(
				`^watchfor-action/${ACTION_VERSION.replaceAll(".", "\\.")} watchfor-js/`,
			),
		);
		expect(waits).toHaveLength(1);
		expect(waits[0]).toBeGreaterThan(START_LEAD_MS - 1000);
	});

	it("turns an API refusal into one readable line", async () => {
		const api = fakeApi({
			"POST /maintenance-windows": apiError(
				403,
				"forbidden",
				"Your plan allows 3 active or upcoming maintenance windows",
			),
		});
		await expect(
			openWindow(
				api.client,
				{
					monitors: [shop],
					tags: [],
					name: "",
					description: "",
					durationMinutes: 30,
					excludeFromUptime: true,
				},
				ctx,
				async () => {},
			),
		).rejects.toThrow(
			"Opening the maintenance window: Your plan allows 3 active or upcoming maintenance windows",
		);
	});
});

describe("closeWindow", () => {
	const completed = windowRow({
		state: "ended",
		ended_at: "2026-12-04T20:07:00.000Z",
		planned_end_at: "2026-12-04T20:30:10.000Z",
	});

	it("ends a running window now and keeps it on record", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`POST /maintenance-windows/${ID}/complete`]: { body: completed },
		});
		const r = await closeWindow(api.client, ID, "end", now);
		expect(r.outcome).toBe("ended");
		expect(r.window).toMatchObject({
			state: "ended",
			ended_at: "2026-12-04T20:07:00.000Z",
		});
		expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			`GET /maintenance-windows/${ID}`,
			`POST /maintenance-windows/${ID}/complete`,
		]);
		const post = api.calls[1];
		expect(post?.body).toBeUndefined();
		expect(post?.headers.get("Idempotency-Key")).toMatch(
			/^watchfor-action:maintenance-end:[0-9a-f]{32}$/,
		);
		expect(post?.headers.get("User-Agent")).toMatch(
			new RegExp(
				`^watchfor-action/${ACTION_VERSION.replaceAll(".", "\\.")} watchfor-js/`,
			),
		);
	});

	it("retries a 5xx on the end-now call with the same idempotency key", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`POST /maintenance-windows/${ID}/complete`]: [
				apiError(503, "internal_error", "Try again"),
				{ body: completed },
			],
		});
		const client = createClient({
			apiKey: "wf_live_test_secret_key",
			baseUrl: "https://watchfor.test",
			fetch: api.fetch,
			maxRetries: 2,
		});
		const r = await closeWindow(client, ID, "end", now);
		expect(r.outcome).toBe("ended");
		const posts = api.calls.filter((c) => c.method === "POST");
		expect(posts).toHaveLength(2);
		expect(posts[0]?.headers.get("Idempotency-Key")).toBe(
			posts[1]?.headers.get("Idempotency-Key"),
		);
	});

	it("treats a window the API no longer counts as running as closed, not as a failure", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`POST /maintenance-windows/${ID}/complete`]: apiError(
				409,
				"conflict",
				"Maintenance window has already ended, so there is nothing to end.",
			),
		});
		const r = await closeWindow(api.client, ID, "end", now);
		expect(r.outcome).toBe("not-running");
		expect(closeMessage(r.outcome, ID, r.window?.name, r.detail)).toBe(
			`Maintenance window "Deploy acme/shop@0123456" (${ID}) is no longer running (Maintenance window has already ended, so there is nothing to end); nothing to do.`,
		);
		expect(api.calls.map((c) => c.method)).toEqual(["GET", "POST"]);
	});

	it("switches the window off on an installation without the end-now call", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`PATCH /maintenance-windows/${ID}`]: {
				body: windowRow({ state: "disabled" }),
			},
		});
		const r = await closeWindow(api.client, ID, "end", now);
		expect(r.outcome).toBe("switched-off");
		expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			`GET /maintenance-windows/${ID}`,
			`POST /maintenance-windows/${ID}/complete`,
			`PATCH /maintenance-windows/${ID}`,
		]);
		expect(api.calls[2]?.body).toEqual({ enabled: false });
		expect(closeMessage(r.outcome, ID)).toContain(
			"uptime exclusion runs to the planned end",
		);
	});

	it("reports a window deleted between reading and ending it as gone", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`POST /maintenance-windows/${ID}/complete`]: apiError(
				404,
				"not_found",
				"Maintenance window not found",
			),
			[`PATCH /maintenance-windows/${ID}`]: apiError(
				404,
				"not_found",
				"Maintenance window not found",
			),
		});
		expect((await closeWindow(api.client, ID, "end", now)).outcome).toBe(
			"not-found",
		);
	});

	it("fails with the API's reason when ending is refused for another cause", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`POST /maintenance-windows/${ID}/complete`]: apiError(
				403,
				"forbidden",
				"This API key is read-only",
			),
		});
		await expect(closeWindow(api.client, ID, "end", now)).rejects.toThrow(
			`Ending maintenance window ${ID}: This API key is read-only. This needs a key with read+write scope.`,
		);
	});

	it("deletes when asked to", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`DELETE /maintenance-windows/${ID}`]: {
				body: { object: "deleted", id: ID, deleted: true },
			},
		});
		expect((await closeWindow(api.client, ID, "delete", now)).outcome).toBe(
			"deleted",
		);
	});

	it("removes a window that never started, which frees its plan slot", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: {
				body: windowRow({ state: "upcoming" }),
			},
			[`DELETE /maintenance-windows/${ID}`]: {
				body: { object: "deleted", id: ID, deleted: true },
			},
		});
		expect((await closeWindow(api.client, ID, "end", now)).outcome).toBe(
			"removed-before-start",
		);
	});

	it("leaves a window scheduled for later alone", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: {
				body: windowRow({
					state: "upcoming",
					starts_at: "2026-12-05T02:00:00.000Z",
				}),
			},
		});
		expect((await closeWindow(api.client, ID, "delete", now)).outcome).toBe(
			"scheduled-later",
		);
		expect(api.calls).toHaveLength(1);
	});

	it("does nothing for an ended or missing window", async () => {
		const ended = fakeApi({
			[`GET /maintenance-windows/${ID}`]: {
				body: windowRow({ state: "ended" }),
			},
		});
		expect((await closeWindow(ended.client, ID, "end", now)).outcome).toBe(
			"already-ended",
		);
		const gone = fakeApi({});
		expect((await closeWindow(gone.client, ID, "end", now)).outcome).toBe(
			"not-found",
		);
	});
});

describe("findLiveWindowByName", () => {
	it("finds the running window and ignores ones planned for later", async () => {
		const api = fakeApi({
			"GET /maintenance-windows": list([
				windowRow({
					id: "a",
					name: "Deploy",
					state: "upcoming",
					starts_at: "2026-12-06T00:00:00Z",
				}),
				windowRow({ id: "b", name: "Deploy", state: "ended" }),
				windowRow({ id: "c", name: "Deploy", state: "active" }),
			]),
		});
		expect((await findLiveWindowByName(api.client, "Deploy", now))?.id).toBe(
			"c",
		);
		expect(await findLiveWindowByName(api.client, "Other", now)).toBeNull();
	});
});
