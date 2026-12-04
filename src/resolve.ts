import type { Monitor, WatchFor } from "watchfor";
import { describeApiError, isApiError } from "./client.js";
import { InputError, isUuid } from "./util.js";

/** The fields of a monitor the action works with. */
export type MonitorRef = Pick<
	Monitor,
	"id" | "name" | "type" | "target" | "status" | "tags"
>;

/**
 * Monitors named in `monitors` (ids or exact names), plus every monitor
 * carrying one of `tags` when `expandTags` is set. Order is kept and each
 * monitor appears once. Unknown ids and names fail loudly: a deploy that
 * silently checks nothing is worse than a red job.
 */
export async function resolveMonitors(
	client: WatchFor,
	refs: string[],
	tags: string[],
	opts: { expandTags: boolean },
): Promise<MonitorRef[]> {
	const out = new Map<string, MonitorRef>();
	for (const ref of refs) {
		const monitor = isUuid(ref)
			? await getById(client, ref)
			: await findByExactName(client, ref, []);
		if (!monitor) {
			throw new InputError(
				`monitors: no monitor ${isUuid(ref) ? "with id" : "named"} "${ref}" in this organization (names match exactly, case included).`,
			);
		}
		out.set(monitor.id as string, monitor);
	}
	if (opts.expandTags) {
		for (const tag of tags) {
			let found = 0;
			for await (const m of client.monitors.iterate({ tag, limit: 100 })) {
				out.set(m.id as string, m as MonitorRef);
				found++;
			}
			if (found === 0) {
				throw new InputError(
					`tags: no monitor carries the tag "${tag}". Tags are stored lowercase; check the spelling on the Monitors page.`,
				);
			}
		}
	}
	return [...out.values()];
}

async function getById(
	client: WatchFor,
	id: string,
): Promise<MonitorRef | null> {
	try {
		return (await client.monitors.get(id)) as MonitorRef;
	} catch (error) {
		if (isApiError(error, 404)) return null;
		throw new Error(describeApiError(error, `Looking up monitor ${id}`));
	}
}

/**
 * The monitor whose name is exactly `name`. When several share it, those
 * carrying every tag in `tags` win; still more than one is an error that
 * lists their ids.
 */
export async function findByExactName(
	client: WatchFor,
	name: string,
	tags: string[],
): Promise<MonitorRef | null> {
	const matches: MonitorRef[] = [];
	// q is a substring search over name and target; filter to exact names.
	for await (const m of client.monitors.iterate({ q: name, limit: 100 })) {
		if (m.name === name) matches.push(m as MonitorRef);
	}
	if (matches.length <= 1) return matches[0] ?? null;
	const tagged =
		tags.length > 0
			? matches.filter((m) => tags.every((t) => (m.tags ?? []).includes(t)))
			: matches;
	if (tagged.length === 1) return tagged[0] ?? null;
	const pool = tagged.length > 0 ? tagged : matches;
	throw new InputError(
		`${pool.length} monitors are named "${name}" (${pool.map((m) => m.id).join(", ")}). Pass the id instead, or add tags that only one of them carries.`,
	);
}

export interface LocationRef {
	id: string;
	name: string;
	city: string | null;
	region: string;
	browser: boolean;
}

const REGION_ORDER = [
	"Europe",
	"North America",
	"Asia",
	"Oceania",
	"South America",
	"Middle East",
	"Africa",
];

/**
 * Location ids for a new or updated monitor. Each entry of `wanted` is a
 * location id, a location name ("Frankfurt, Germany") or a city
 * ("Frankfurt"), case-insensitive. Empty → a default spread: one location
 * per region, Europe and North America first, as many regions as the plan
 * allows (at most 3).
 */
export function pickLocations(
	all: LocationRef[],
	wanted: string[],
	maxRegions: number,
): string[] {
	const monitoring = all.filter((l) => !l.browser);
	if (wanted.length > 0) {
		return wanted.map((w) => {
			if (isUuid(w)) {
				const byId = all.find((l) => l.id.toLowerCase() === w.toLowerCase());
				if (!byId) {
					throw new InputError(
						`locations: no location with id ${w}. Ids come from GET /api/v1/locations.`,
					);
				}
				return byId.id;
			}
			const key = w.toLowerCase();
			const match =
				monitoring.find((l) => l.name.toLowerCase() === key) ??
				monitoring.find((l) => (l.city ?? "").toLowerCase() === key) ??
				all.find((l) => l.name.toLowerCase() === key);
			if (!match) {
				throw new InputError(
					`locations: no location called "${w}". Available: ${monitoring.map((l) => l.name).join("; ")}.`,
				);
			}
			return match.id;
		});
	}
	const limit = Math.min(3, maxRegions > 0 ? maxRegions : 3);
	const picked: LocationRef[] = [];
	const regions = [
		...REGION_ORDER,
		...monitoring.map((l) => l.region).filter((r) => !REGION_ORDER.includes(r)),
	];
	for (const region of regions) {
		if (picked.length >= limit) break;
		const l = monitoring.find(
			(x) => x.region === region && !picked.some((p) => p.region === region),
		);
		if (l) picked.push(l);
	}
	if (picked.length === 0) {
		throw new InputError(
			"locations: the organization has no probe locations to pick from; pass `locations` explicitly.",
		);
	}
	return picked.map((l) => l.id);
}
