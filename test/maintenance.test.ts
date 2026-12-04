import { describe, expect, it } from "vitest";
import {
	buildWindowBody,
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
			/^watchfor-action\/1\.0\.0 watchfor-js\//,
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
	it("switches a running window off and keeps it on record", async () => {
		const api = fakeApi({
			[`GET /maintenance-windows/${ID}`]: { body: windowRow() },
			[`PATCH /maintenance-windows/${ID}`]: {
				body: windowRow({ state: "disabled" }),
			},
		});
		const r = await closeWindow(api.client, ID, "end", now);
		expect(r.outcome).toBe("ended");
		expect(api.calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
		expect(api.calls[1]?.body).toEqual({ enabled: false });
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
