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
	| "deleted"
	| "already-ended"
	| "not-found"
	| "removed-before-start"
	| "scheduled-later";

/** An upcoming window starting later than this is someone's planned
 *  maintenance, not this deploy's: closing leaves it alone. */
const FUTURE_GRACE_MS = 2 * 60_000;

/**
 * Close a window early. `end` keeps it on record: a running window is
 * switched off (alerts resume within a minute), so the maintenance list
 * and the activity log still show the deploy. A window that never started
 * has nothing to keep and is deleted, which also frees its plan slot.
 * `delete` removes it in every case and lifts its silences at once.
 */
export async function closeWindow(
	client: WatchFor,
	id: string,
	mode: CloseMode,
	now: Date = new Date(),
): Promise<{ outcome: CloseOutcome; window: MaintenanceWindow | null }> {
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
		const updated = await client.maintenanceWindows.update(id, {
			enabled: false,
		});
		return { outcome: "ended", window: updated };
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
): string {
	const label = name ? `"${name}" (${id})` : id;
	switch (outcome) {
		case "ended":
			return `Maintenance window ${label} switched off; alerts resume within a minute.`;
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
