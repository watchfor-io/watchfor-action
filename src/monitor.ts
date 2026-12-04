import type { Monitor, MonitorDetail, WatchFor } from "watchfor";
import { describeApiError, isApiError } from "./client.js";
import { idempotencyKey, type RunContext, runUrl } from "./github.js";
import type { Inputs } from "./inputs.js";
import {
	findByExactName,
	type LocationRef,
	type MonitorRef,
	pickLocations,
} from "./resolve.js";
import { InputError, isUuid, truncate } from "./util.js";

/** Types WatchFor places itself, or that take no locations at all. */
const NO_LOCATION_TYPES = new Set(["heartbeat", "safe_browsing", "ports"]);

export type MonitorSpec = Pick<
	Inputs,
	| "name"
	| "type"
	| "url"
	| "interval"
	| "tags"
	| "locations"
	| "config"
	| "description"
>;

export interface UpsertResult {
	monitor: Monitor;
	created: boolean;
	/** Fields sent in the update; empty when nothing differed. */
	changed: string[];
}

/** Values a read returns for write-only credentials. */
const REDACTED = "[redacted]";

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((x) => set.has(x));
}

/**
 * The PATCH body that brings `current` to the spec, or {} when it already
 * matches. Only what the workflow states is compared: an input left empty
 * never resets a value someone set in the dashboard.
 */
export function diffMonitor(
	current: MonitorDetail,
	spec: MonitorSpec,
	locationIds: string[] | null,
): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	if (spec.url && spec.type !== "heartbeat" && current.target !== spec.url) {
		patch.target = spec.url;
	}
	if (
		spec.interval !== undefined &&
		current.interval_seconds !== spec.interval
	) {
		patch.interval = spec.interval;
	}
	if (spec.tags.length > 0 && !sameSet(current.tags ?? [], spec.tags)) {
		patch.tags = spec.tags;
	}
	if (locationIds && !sameSet(current.locations ?? [], locationIds)) {
		patch.locations = locationIds;
	}
	if (spec.description && (current.description ?? "") !== spec.description) {
		patch.description = spec.description;
	}
	if (spec.config) {
		const stored = (current.config ?? {}) as Record<string, unknown>;
		const differs = Object.entries(spec.config).some(
			([key, value]) =>
				stored[key] !== REDACTED && !sameJson(stored[key], value),
		);
		if (differs) patch.config = spec.config;
	}
	return patch;
}

export function defaultMonitorDescription(ctx: RunContext): string {
	const from = ctx.repository ? ` from ${ctx.repository}` : "";
	const url = runUrl(ctx);
	return truncate(
		`Managed by the WatchFor GitHub Action${from}.${url ? ` Created in ${url}` : ""}`,
		500,
	);
}

async function locationIdsFor(
	client: WatchFor,
	spec: MonitorSpec,
	forCreate: boolean,
): Promise<string[] | null> {
	if (NO_LOCATION_TYPES.has(spec.type)) return null;
	if (!forCreate && spec.locations.length === 0) return null;
	try {
		const all = (await client.locations()).data as unknown as LocationRef[];
		let maxRegions = -1;
		if (spec.locations.length === 0) {
			const plan = await client.plan();
			const limits = (plan.limits ?? {}) as { max_regions?: number };
			maxRegions = limits.max_regions ?? -1;
		}
		return pickLocations(all, spec.locations, maxRegions);
	} catch (error) {
		if (error instanceof InputError) throw error;
		throw new Error(describeApiError(error, "Reading probe locations"));
	}
}

export async function upsertMonitor(
	client: WatchFor,
	spec: MonitorSpec,
	ctx: RunContext,
): Promise<UpsertResult> {
	const existing = await findByExactName(client, spec.name, spec.tags);
	if (!existing) {
		const locations = await locationIdsFor(client, spec, true);
		const body = {
			name: spec.name,
			type: spec.type,
			...(spec.type === "heartbeat" ? {} : { target: spec.url }),
			...(spec.interval !== undefined ? { interval: spec.interval } : {}),
			...(locations ? { locations } : {}),
			...(spec.tags.length > 0 ? { tags: spec.tags } : {}),
			description: spec.description || defaultMonitorDescription(ctx),
			...(spec.config ? { config: spec.config } : {}),
		};
		try {
			const monitor = await client.monitors.create(
				body as Parameters<WatchFor["monitors"]["create"]>[0],
				idempotencyKey(ctx, "monitor", JSON.stringify(body)),
			);
			return { monitor, created: true, changed: [] };
		} catch (error) {
			throw new Error(
				describeApiError(error, `Creating monitor "${spec.name}"`),
			);
		}
	}
	if (existing.type !== spec.type) {
		throw new InputError(
			`A ${existing.type} monitor named "${spec.name}" already exists (${existing.id}); a monitor's type can't change. Use another name, or delete it first with command: monitor-delete.`,
		);
	}
	let current: MonitorDetail;
	try {
		current = await client.monitors.get(existing.id as string);
	} catch (error) {
		throw new Error(describeApiError(error, `Reading monitor "${spec.name}"`));
	}
	const locations = await locationIdsFor(client, spec, false);
	const patch = diffMonitor(current, spec, locations);
	const changed = Object.keys(patch);
	if (changed.length === 0) {
		return { monitor: current, created: false, changed };
	}
	try {
		const monitor = await client.monitors.update(existing.id as string, patch);
		return { monitor, created: false, changed };
	} catch (error) {
		throw new Error(describeApiError(error, `Updating monitor "${spec.name}"`));
	}
}

export interface DeleteResult {
	deleted: MonitorRef[];
	/** References that matched nothing (already gone is not an error). */
	missing: string[];
	/** Monitors found by name but without every tag in `tags`. */
	kept: MonitorRef[];
}

/**
 * Delete the monitors named in `refs` (ids or exact names). With `tags`, a
 * monitor is only deleted when it carries every one of them — a guard for
 * cleanup jobs, so a same-named monitor someone made by hand survives.
 * Deleting what is already gone succeeds: a pull request closed twice, or
 * a re-run, must not turn the job red.
 */
export async function deleteMonitors(
	client: WatchFor,
	refs: string[],
	tags: string[],
): Promise<DeleteResult> {
	const result: DeleteResult = { deleted: [], missing: [], kept: [] };
	for (const ref of refs) {
		let monitor: MonitorRef | null;
		if (isUuid(ref)) {
			try {
				monitor = (await client.monitors.get(ref)) as MonitorRef;
			} catch (error) {
				if (!isApiError(error, 404)) {
					throw new Error(describeApiError(error, `Looking up monitor ${ref}`));
				}
				monitor = null;
			}
		} else {
			monitor = await findByExactName(client, ref, tags);
		}
		if (!monitor) {
			result.missing.push(ref);
			continue;
		}
		if (
			tags.length > 0 &&
			!tags.every((t) => (monitor.tags ?? []).includes(t))
		) {
			result.kept.push(monitor);
			continue;
		}
		try {
			await client.monitors.delete(monitor.id as string);
			result.deleted.push(monitor);
		} catch (error) {
			if (isApiError(error, 404)) {
				result.missing.push(ref);
				continue;
			}
			throw new Error(
				describeApiError(error, `Deleting monitor "${monitor.name}"`),
			);
		}
	}
	return result;
}
