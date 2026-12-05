import { randomUUID } from "node:crypto";
import type { MaintenanceWindow, WatchFor } from "watchfor";
import { describeApiError, isApiError } from "./client.js";
import {
	defaultDescription,
	defaultWindowName,
	idempotencyKey,
	type RunContext,
} from "./github.js";
import type { CloseMode } from "./inputs.js";
import type { MonitorRef } from "./resolve.js";
import { isUuid, sleep, truncate } from "./util.js";

/**
 * A window starting this far ahead is armed by the API at once, so alerts
 * are muted from its first second instead of from the next minute's sweep.
 * The step waits it out before returning.
 */
export const START_LEAD_MS = 10_000;

export interface OpenWindowParams {
	monitors: MonitorRef[];
	tags: string[];
	name: string;
	description: string;
	durationMinutes: number;
	excludeFromUptime: boolean;
	now?: Date;
}

export function buildWindowBody(params: OpenWindowParams, ctx: RunContext) {
	const now = params.now ?? new Date();
	return {
		name: truncate(params.name || defaultWindowName(ctx), 100),
		description: truncate(params.description || defaultDescription(ctx), 1000),
		startsAt: new Date(now.getTime() + START_LEAD_MS).toISOString(),
		durationMinutes: params.durationMinutes,
		monitorIds: params.monitors.map((m) => m.id as string),
		monitorTags: params.tags,
		recurrence: "once" as const,
		suppressAlerts: true,
		markMaintenance: true,
		excludeFromSla: params.excludeFromUptime,
	};
}

export async function openWindow(
	client: WatchFor,
	params: OpenWindowParams,
	ctx: RunContext,
	wait: (ms: number) => Promise<void> = sleep,
): Promise<MaintenanceWindow> {
	const body = buildWindowBody(params, ctx);
	let win: MaintenanceWindow;
	try {
		win = await client.maintenanceWindows.create(
			body,
			idempotencyKey(ctx, "maintenance", JSON.stringify(body)),
		);
	} catch (error) {
		throw new Error(describeApiError(error, "Opening the maintenance window"));
	}
	const startsIn = Date.parse(body.startsAt) - Date.now();
	if (startsIn > 0) await wait(startsIn + 500);
	return win;
}

export type CloseOutcome =
	| "ended"
	| "switched-off"
	| "deleted"
	| "already-ended"
	| "not-running"
	| "not-found"
	| "removed-before-start"
	| "scheduled-later";

export interface CloseResult {
	outcome: CloseOutcome;
	window: MaintenanceWindow | null;
	/** The API's reason when it refused to end the window (not-running). */
	detail?: string;
}

/** An upcoming window starting later than this is someone's planned
 *  maintenance, not this deploy's: closing leaves it alone. */
const FUTURE_GRACE_MS = 2 * 60_000;

/** The answer of POST /maintenance-windows/{id}/complete. */
export type CompletedWindow = MaintenanceWindow & {
	ended_at?: string;
	planned_end_at?: string;
};

interface SdkRequest {
	request(
		method: string,
		path: string,
		opts?: { idempotencyKey?: string },
	): Promise<unknown>;
}

/**
 * Ends a running window now: alerts resume at once and the uptime
 * exclusion stops at this moment instead of the planned end. The pinned
 * SDK (watchfor 0.29.0) predates this endpoint, so the call goes through
 * the SDK's own request path: the same key, base URL, timeout, error type
 * and retries as every other call. The idempotency key makes the POST
 * safe to retry after a 5xx or a lost connection, like the PATCH it
 * replaces; a retry that reaches the API twice gets the first answer back
 * instead of a refusal. Switch to the SDK method once it has one.
 */
export async function completeWindow(
	client: WatchFor,
	id: string,
	idempotencyKey = `watchfor-action:maintenance-end:${randomUUID().replaceAll("-", "")}`,
): Promise<CompletedWindow> {
	const sdk = client as unknown as SdkRequest;
	return (await sdk.request(
		"POST",
		`/maintenance-windows/${encodeURIComponent(id)}/complete`,
		{ idempotencyKey },
	)) as CompletedWindow;
}

/**
 * Close a window early. `end` keeps it on record: a running window is
 * ended now (alerts resume at once and its uptime exclusion stops here),
 * so the maintenance list and the activity log still show the deploy. A
 * window that never started has nothing to keep and is deleted, which
 * also frees its plan slot. `delete` removes it in every case and lifts
 * its silences at once.
 *
 * A window the API no longer counts as running (it ended on its own, or
 * someone switched it off in the meantime) is not an error: there is
 * nothing left to close. A 404 from the end-now call means the window was
 * deleted meanwhile, or the base URL points at a WatchFor installation
 * older than the endpoint; switching the window off tells the two apart
 * and, on an older installation, still brings alerts back.
 */
export async function closeWindow(
	client: WatchFor,
	id: string,
	mode: CloseMode,
	now: Date = new Date(),
): Promise<CloseResult> {
	let win: MaintenanceWindow;
	try {
		win = await client.maintenanceWindows.get(id);
	} catch (error) {
		if (isApiError(error, 404)) return { outcome: "not-found", window: null };
		throw new Error(
			describeApiError(error, `Reading maintenance window ${id}`),
		);
	}
	if (win.state === "ended" || win.state === "disabled") {
		return { outcome: "already-ended", window: win };
	}
	if (
		win.state === "upcoming" &&
		Date.parse(win.starts_at ?? "") > now.getTime() + FUTURE_GRACE_MS
	) {
		return { outcome: "scheduled-later", window: win };
	}
	try {
		if (mode === "delete" || win.state === "upcoming") {
			await client.maintenanceWindows.delete(id);
			return {
				outcome: win.state === "upcoming" ? "removed-before-start" : "deleted",
				window: win,
			};
		}
	} catch (error) {
		if (isApiError(error, 404)) return { outcome: "not-found", window: win };
		throw new Error(
			describeApiError(error, `Closing maintenance window ${id}`),
		);
	}
	try {
		return { outcome: "ended", window: await completeWindow(client, id) };
	} catch (error) {
		if (isApiError(error, 409)) {
			return { outcome: "not-running", window: win, detail: error.message };
		}
		if (!isApiError(error, 404)) {
			throw new Error(
				describeApiError(error, `Ending maintenance window ${id}`),
			);
		}
	}
	try {
		const updated = await client.maintenanceWindows.update(id, {
			enabled: false,
		});
		return { outcome: "switched-off", window: updated };
	} catch (error) {
		if (isApiError(error, 404)) return { outcome: "not-found", window: win };
		throw new Error(
			describeApiError(error, `Closing maintenance window ${id}`),
		);
	}
}

/**
 * The window called exactly `name` that is running now (or starting
 * within a minute or two, as one this action just opened is). A window
 * scheduled for later is never picked.
 */
export async function findLiveWindowByName(
	client: WatchFor,
	name: string,
	now: Date = new Date(),
): Promise<MaintenanceWindow | null> {
	for await (const w of client.maintenanceWindows.iterate({ limit: 100 })) {
		if (w.name !== name) continue;
		if (w.state === "active") return w;
		if (
			w.state === "upcoming" &&
			Date.parse(w.starts_at ?? "") <= now.getTime() + FUTURE_GRACE_MS
		) {
			return w;
		}
	}
	return null;
}

export function closeMessage(
	outcome: CloseOutcome,
	id: string,
	name?: string,
	detail?: string,
): string {
	const label = name ? `"${name}" (${id})` : id;
	switch (outcome) {
		case "ended":
			return `Maintenance window ${label} ended now; alerts resume at once and its uptime exclusion stops here instead of at the planned end.`;
		case "switched-off":
			return `Maintenance window ${label} switched off; alerts resume within a minute. This WatchFor installation cannot end a window early, so its uptime exclusion runs to the planned end.`;
		case "not-running":
			return `Maintenance window ${label} is no longer running${detail ? ` (${detail.replace(/\.$/, "")})` : ""}; nothing to do.`;
		case "deleted":
			return `Maintenance window ${label} deleted; alerts resume now.`;
		case "removed-before-start":
			return `Maintenance window ${label} closed within its first minute and was removed; alerts resume now.`;
		case "scheduled-later":
			return `Maintenance window ${label} is scheduled for later, not running; left as it is.`;
		case "already-ended":
			return `Maintenance window ${label} had already ended; nothing to do.`;
		case "not-found":
			return `Maintenance window ${label} no longer exists; nothing to do.`;
	}
}

export function assertWindowId(id: string): void {
	if (!isUuid(id)) {
		throw new Error(
			`maintenance-id: "${id}" is not a maintenance window id (a UUID from the maintenance-start step's output).`,
		);
	}
}
