import { describe, expect, it } from "vitest";
import type { MonitorDetail } from "watchfor";
import {
	deleteMonitors,
	diffMonitor,
	type MonitorSpec,
	upsertMonitor,
} from "../src/monitor.js";
import {
	findByExactName,
	type LocationRef,
	pickLocations,
} from "../src/resolve.js";
import { apiError, ctx, fakeApi, list } from "./helpers.js";

const LOCATIONS: LocationRef[] = [
	{
		id: "50f2b028-0000-4000-8000-000000000001",
		name: "Cape Town, South Africa",
		city: "Cape Town",
		region: "Africa",
		browser: false,
	},
	{
		id: "0d1f6d44-0000-4000-8000-000000000002",
		name: "Frankfurt, Germany",
		city: "Frankfurt",
		region: "Europe",
		browser: false,
	},
	{
		id: "5aa356ca-0000-4000-8000-000000000003",
		name: "London, United Kingdom",
		city: "London",
		region: "Europe",
		browser: false,
	},
	{
		id: "57106482-0000-4000-8000-000000000004",
		name: "Vilnius, Lithuania (Browser)",
		city: "Vilnius",
		region: "Europe",
		browser: true,
	},
	{
		id: "dd97687b-0000-4000-8000-000000000005",
		name: "N. Virginia, USA",
		city: "Ashburn",
		region: "North America",
		browser: false,
	},
	{
		id: "a818fda4-0000-4000-8000-000000000006",
		name: "Tokyo, Japan",
		city: "Tokyo",
		region: "Asia",
		browser: false,
	},
];

const MID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const spec: MonitorSpec = {
	name: "preview-pr-42",
	type: "http",
	url: "https://pr-42.preview.example.dev",
	interval: undefined,
	tags: ["preview", "pr-42"],
	locations: [],
	config: undefined,
	description: "",
};

describe("pickLocations", () => {
	it("spreads one monitoring location per region, Europe and North America first", () => {
		expect(pickLocations(LOCATIONS, [], -1)).toEqual([
			LOCATIONS[1]?.id,
			LOCATIONS[4]?.id,
			LOCATIONS[5]?.id,
		]);
	});

	it("stays inside the plan's region limit", () => {
		expect(pickLocations(LOCATIONS, [], 1)).toEqual([LOCATIONS[1]?.id]);
	});

	it("takes ids, names and cities, case-insensitive", () => {
		expect(
			pickLocations(
				LOCATIONS,
				["frankfurt", "London, United Kingdom", LOCATIONS[5]?.id as string],
				-1,
			),
		).toEqual([LOCATIONS[1]?.id, LOCATIONS[2]?.id, LOCATIONS[5]?.id]);
	});

	it("names the choices when a location is unknown", () => {
		expect(() => pickLocations(LOCATIONS, ["Atlantis"], -1)).toThrow(
			/no location called "Atlantis".*Frankfurt, Germany/,
		);
	});
});

describe("diffMonitor", () => {
	const current = {
		id: MID,
		name: "preview-pr-42",
		type: "http",
		target: "https://pr-42.preview.example.dev",
		interval_seconds: 60,
		tags: ["pr-42", "preview"],
		locations: [LOCATIONS[1]?.id],
		description: "Managed by the WatchFor GitHub Action",
		config: { timeoutSeconds: 10, bearerToken: "[redacted]" },
	} as unknown as MonitorDetail;

	it("sends nothing when the monitor already matches (tag order ignored)", () => {
		expect(diffMonitor(current, spec, null)).toEqual({});
	});

	it("sends only what the workflow states and differs", () => {
		expect(
			diffMonitor(
				current,
				{
					...spec,
					url: "https://pr-42b.preview.example.dev",
					interval: 120,
					config: { timeoutSeconds: 10 },
				},
				[LOCATIONS[1]?.id as string],
			),
		).toEqual({ target: "https://pr-42b.preview.example.dev", interval: 120 });
	});

	it("does not resend a write-only credential it cannot compare", () => {
		expect(
			diffMonitor(current, { ...spec, config: { bearerToken: "abc" } }, null),
		).toEqual({});
		expect(
			diffMonitor(
				current,
				{ ...spec, config: { bearerToken: "abc", timeoutSeconds: 20 } },
				null,
			),
		).toEqual({
			config: { bearerToken: "abc", timeoutSeconds: 20 },
		});
	});
});

describe("upsertMonitor", () => {
	it("creates a missing monitor with default locations and a traceable description", async () => {
		const api = fakeApi({
			"GET /monitors": list([
				{ id: "x", name: "preview-pr-421", type: "http" },
			]),
			"GET /locations": list(LOCATIONS),
			"GET /plan": {
				body: { object: "plan", name: "Pro", limits: { max_regions: 3 } },
			},
			"POST /monitors": (call) => ({
				status: 201,
				body: { id: MID, ...(call.body as object) },
			}),
		});
		const r = await upsertMonitor(api.client, spec, ctx);
		expect(r.created).toBe(true);
		const create = api.calls.find((c) => c.method === "POST");
		expect(create?.body).toEqual({
			name: "preview-pr-42",
			type: "http",
			target: "https://pr-42.preview.example.dev",
			locations: [LOCATIONS[1]?.id, LOCATIONS[4]?.id, LOCATIONS[5]?.id],
			tags: ["preview", "pr-42"],
			description:
				"Managed by the WatchFor GitHub Action from acme/shop. Created in https://github.com/acme/shop/actions/runs/4242",
		});
		expect(create?.headers.get("Idempotency-Key")).toMatch(
			/^watchfor-action:monitor:/,
		);
		// The name search is a substring search; the exact name decides.
		expect(api.calls[0]?.query.get("q")).toBe("preview-pr-42");
	});

	it("leaves a matching monitor untouched (no write, no activity-log noise)", async () => {
		const api = fakeApi({
			"GET /monitors": list([
				{
					id: MID,
					name: "preview-pr-42",
					type: "http",
					tags: ["preview", "pr-42"],
				},
			]),
			[`GET /monitors/${MID}`]: {
				body: {
					id: MID,
					name: "preview-pr-42",
					type: "http",
					target: spec.url,
					tags: ["preview", "pr-42"],
					locations: [],
				},
			},
		});
		const r = await upsertMonitor(api.client, spec, ctx);
		expect(r).toMatchObject({ created: false, changed: [] });
		expect(
			api.calls.some((c) => c.method === "PATCH" || c.method === "POST"),
		).toBe(false);
	});

	it("updates a changed target", async () => {
		const api = fakeApi({
			"GET /monitors": list([{ id: MID, name: "preview-pr-42", type: "http" }]),
			[`GET /monitors/${MID}`]: {
				body: {
					id: MID,
					name: "preview-pr-42",
					type: "http",
					target: "https://old.example.dev",
					tags: ["preview", "pr-42"],
				},
			},
			[`PATCH /monitors/${MID}`]: (call) => ({
				body: { id: MID, name: "preview-pr-42", ...(call.body as object) },
			}),
		});
		const r = await upsertMonitor(api.client, spec, ctx);
		expect(r.changed).toEqual(["target"]);
		expect(api.calls.at(-1)?.body).toEqual({ target: spec.url });
	});

	it("refuses to change a monitor's type", async () => {
		const api = fakeApi({
			"GET /monitors": list([{ id: MID, name: "preview-pr-42", type: "tcp" }]),
		});
		await expect(upsertMonitor(api.client, spec, ctx)).rejects.toThrow(
			/tcp monitor named "preview-pr-42" already exists/,
		);
	});
});

describe("findByExactName", () => {
	it("asks for an id when the name is ambiguous", async () => {
		const api = fakeApi({
			"GET /monitors": list([
				{ id: "a", name: "Shop", tags: [] },
				{ id: "b", name: "Shop", tags: [] },
			]),
		});
		await expect(findByExactName(api.client, "Shop", [])).rejects.toThrow(
			/2 monitors are named "Shop" \(a, b\)/,
		);
	});

	it("lets tags pick one of several same-named monitors", async () => {
		const api = fakeApi({
			"GET /monitors": list([
				{ id: "a", name: "Shop", tags: ["prod"] },
				{ id: "b", name: "Shop", tags: ["staging"] },
			]),
		});
		expect((await findByExactName(api.client, "Shop", ["staging"]))?.id).toBe(
			"b",
		);
	});
});

describe("deleteMonitors", () => {
	it("deletes by name, keeps a same-named monitor without the tags, and treats gone as done", async () => {
		const api = fakeApi({
			"GET /monitors": (call) =>
				call.query.get("q") === "preview-pr-42"
					? list([{ id: MID, name: "preview-pr-42", tags: ["preview"] }])
					: call.query.get("q") === "hand-made"
						? list([{ id: "h", name: "hand-made", tags: [] }])
						: list([]),
			[`DELETE /monitors/${MID}`]: {
				body: { object: "deleted", id: MID, deleted: true },
			},
		});
		const r = await deleteMonitors(
			api.client,
			["preview-pr-42", "hand-made", "never-existed"],
			["preview"],
		);
		expect(r.deleted.map((m) => m.id)).toEqual([MID]);
		expect(r.kept.map((m) => m.id)).toEqual(["h"]);
		expect(r.missing).toEqual(["never-existed"]);
		expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
	});

	it("treats an unknown id as already deleted", async () => {
		const api = fakeApi({
			[`GET /monitors/${MID}`]: apiError(404, "not_found", "Monitor not found"),
		});
		expect((await deleteMonitors(api.client, [MID], [])).missing).toEqual([
			MID,
		]);
	});
});
