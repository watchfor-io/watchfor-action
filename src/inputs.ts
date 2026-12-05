import {
	type PingTarget,
	parsePingUrl,
	parseRunId,
	parseSignal,
	type Signal,
} from "./heartbeat.js";
import {
	InputError,
	parseBoolean,
	parseDurationMinutes,
	parseList,
} from "./util.js";

export const COMMANDS = [
	"maintenance",
	"maintenance-start",
	"maintenance-end",
	"check",
	"monitor",
	"monitor-delete",
	"heartbeat",
] as const;
export type Command = (typeof COMMANDS)[number];

export type FailOn = "error" | "warning" | "never";
export type CloseMode = "end" | "delete";
export type StatusRange = readonly [number, number];

export const GRADES = ["A+", "A", "B", "C", "D", "F"] as const;
export type Grade = (typeof GRADES)[number];

export interface Inputs {
	apiKey: string;
	command: Command;
	baseUrl: string;
	monitors: string[];
	tags: string[];
	name: string;
	description: string;
	durationMinutes: number;
	maintenanceId: string;
	close: CloseMode;
	excludeFromUptime: boolean;
	url: string;
	diagnostics: string[];
	diagnosticOptions: Record<string, Record<string, unknown>>;
	expectedStatus: StatusRange[];
	minGrade: Grade | null;
	failOn: FailOn;
	timeoutSeconds: number;
	type: string;
	interval: number | undefined;
	locations: string[];
	config: Record<string, unknown> | undefined;
	/** heartbeat only; null for every other command. */
	ping: PingTarget | null;
	signal: Signal;
	runId: string;
}

/** Reads one input by its action.yml name; "" when unset. */
export type InputReader = (name: string) => string;

export const DEFAULT_BASE_URL = "https://watchfor.io";

export function parseInputs(read: InputReader): Inputs {
	const commandRaw = read("command").trim().toLowerCase();
	if (!(COMMANDS as readonly string[]).includes(commandRaw)) {
		throw new InputError(
			`command: "${commandRaw}" is not a command. Use one of: ${COMMANDS.join(", ")}.`,
		);
	}
	const command = commandRaw as Command;

	// A heartbeat only pings its URL; it never calls the API.
	const apiKey = read("api-key").trim();
	if (!apiKey && command !== "heartbeat") {
		throw new InputError(
			"api-key is empty. Create an API key in WatchFor (Settings → API keys, read+write scope), store it as a repository secret such as WATCHFOR_API_KEY and pass it as api-key from secrets.WATCHFOR_API_KEY. Secrets are not passed to workflows triggered from forks.",
		);
	}

	const baseUrl = (read("base-url").trim() || DEFAULT_BASE_URL).replace(
		/\/+$/,
		"",
	);
	if (!/^https?:\/\//i.test(baseUrl)) {
		throw new InputError(
			`base-url: "${baseUrl}" must start with https:// (for example https://watchfor.io).`,
		);
	}

	const durationRaw = read("duration").trim() || "30m";
	const durationMinutes = parseDurationMinutes(durationRaw, "duration");
	if (durationMinutes < 5 || durationMinutes > 43_200) {
		throw new InputError(
			`duration: a maintenance window lasts 5 minutes to 30 days (got ${durationMinutes} minutes).`,
		);
	}

	const closeRaw = (read("close").trim() || "end").toLowerCase();
	if (closeRaw !== "end" && closeRaw !== "delete") {
		throw new InputError(`close: use "end" or "delete" (got "${closeRaw}").`);
	}

	const failOnRaw = (read("fail-on").trim() || "error").toLowerCase();
	if (!["error", "warning", "never"].includes(failOnRaw)) {
		throw new InputError(
			`fail-on: use "error", "warning" or "never" (got "${failOnRaw}").`,
		);
	}

	const timeoutRaw = read("timeout").trim() || "300";
	if (!/^\d+$/.test(timeoutRaw) || Number(timeoutRaw) < 10) {
		throw new InputError(
			`timeout: seconds to wait for check results, 10 or more (got "${timeoutRaw}").`,
		);
	}

	const intervalRaw = read("interval").trim();
	let interval: number | undefined;
	if (intervalRaw) {
		interval = parseDurationSeconds(intervalRaw);
	}

	const minGradeRaw = read("min-grade").trim().toUpperCase();
	if (minGradeRaw && !(GRADES as readonly string[]).includes(minGradeRaw)) {
		throw new InputError(
			`min-grade: use one of ${GRADES.join(", ")} (got "${minGradeRaw}").`,
		);
	}

	const inputs: Inputs = {
		apiKey,
		command,
		baseUrl,
		monitors: parseList(read("monitors")),
		tags: parseList(read("tags")).map((t) => t.toLowerCase()),
		name: read("name").trim(),
		description: read("description").trim(),
		durationMinutes,
		maintenanceId: read("maintenance-id").trim(),
		close: closeRaw,
		excludeFromUptime: parseBoolean(
			read("exclude-from-uptime") || "true",
			"exclude-from-uptime",
		),
		url: read("url").trim(),
		diagnostics: parseList(read("diagnostics")).map((d) => d.toLowerCase()),
		diagnosticOptions: parseJsonObject(
			read("diagnostic-options"),
			"diagnostic-options",
		) as Record<string, Record<string, unknown>>,
		expectedStatus: parseStatusRanges(read("expected-status") || "200-399"),
		minGrade: (minGradeRaw || null) as Grade | null,
		failOn: failOnRaw as FailOn,
		timeoutSeconds: Number(timeoutRaw),
		type: (read("type").trim() || "http").toLowerCase(),
		interval,
		locations: parseList(read("locations")),
		config: read("config").trim()
			? parseJsonObject(read("config"), "config")
			: undefined,
		ping: null,
		signal: { kind: "success" },
		runId: "",
	};
	if (command === "heartbeat") {
		inputs.ping = parsePingUrl(read("ping-url"), baseUrl === DEFAULT_BASE_URL);
		inputs.signal = parseSignal(read("status"));
		inputs.runId = parseRunId(read("run-id"));
	}
	validateForCommand(inputs);
	return inputs;
}

function validateForCommand(i: Inputs): void {
	switch (i.command) {
		case "maintenance":
		case "maintenance-start":
			if (i.monitors.length === 0 && i.tags.length === 0) {
				throw new InputError(
					`${i.command} needs the monitors to cover: set \`monitors\` (ids or exact names) and/or \`tags\`.`,
				);
			}
			break;
		case "maintenance-end":
			if (!i.maintenanceId && !i.name) {
				throw new InputError(
					"maintenance-end needs `maintenance-id` (the output of the maintenance-start step) or the window's exact `name`.",
				);
			}
			break;
		case "check":
			if (
				i.monitors.length === 0 &&
				i.tags.length === 0 &&
				i.diagnostics.length === 0
			) {
				throw new InputError(
					"check needs something to check: `monitors` and/or `tags` (check now on existing monitors), or `diagnostics` with a `url` (live checks).",
				);
			}
			if (i.diagnostics.length > 0 && !i.url) {
				throw new InputError(
					"diagnostics run against `url`: set it, e.g. `url: https://example.com`.",
				);
			}
			break;
		case "monitor":
			if (!i.name) {
				throw new InputError(
					"monitor needs a `name`: the monitor is found by its exact name, created when missing and updated when it differs.",
				);
			}
			if (i.name.length > 50) {
				throw new InputError(
					`name: monitor names are at most 50 characters (got ${i.name.length}).`,
				);
			}
			if (!i.url && i.type !== "heartbeat") {
				throw new InputError(
					"monitor needs a `url` (the target to watch, e.g. the preview environment's URL).",
				);
			}
			if (i.tags.length > 10) {
				throw new InputError("tags: a monitor carries at most 10 tags.");
			}
			break;
		case "monitor-delete":
			if (!i.name && i.monitors.length === 0) {
				throw new InputError(
					"monitor-delete needs the monitor's exact `name` or `monitors` (ids or exact names). `tags` only narrow a name match, so a tag alone never deletes anything.",
				);
			}
			break;
	}
}

/** Check interval: `60`, `90s`, `5m`, `1h`. */
function parseDurationSeconds(raw: string): number {
	const text = raw.trim().toLowerCase();
	const m = /^(\d+)\s*(s|m|h)?$/.exec(text);
	if (!m) {
		throw new InputError(
			`interval: "${raw}" is not an interval. Use seconds (60) or units: 30s, 5m, 1h.`,
		);
	}
	const n = Number(m[1]);
	const seconds = m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : n;
	if (seconds < 1 || seconds > 86_400) {
		throw new InputError(
			`interval: 1 second to 24 hours (got ${seconds} seconds).`,
		);
	}
	return seconds;
}

export function parseStatusRanges(raw: string): StatusRange[] {
	const ranges: StatusRange[] = [];
	for (const token of parseList(raw.replace(/\s+/g, ","))) {
		const t = token.toLowerCase();
		let range: StatusRange | null = null;
		if (/^[1-5]xx$/.test(t)) {
			const base = Number(t[0]) * 100;
			range = [base, base + 99];
		} else if (/^\d{3}$/.test(t)) {
			range = [Number(t), Number(t)];
		} else if (/^\d{3}-\d{3}$/.test(t)) {
			const [a, b] = t.split("-").map(Number) as [number, number];
			if (a <= b) range = [a, b];
		}
		if (!range || range[0] < 100 || range[1] > 599) {
			throw new InputError(
				`expected-status: "${token}" is not a status code, range or class. Examples: 200, 200-399, 2xx, "200,301".`,
			);
		}
		ranges.push(range);
	}
	if (ranges.length === 0) {
		throw new InputError("expected-status: give at least one status code.");
	}
	return ranges;
}

function parseJsonObject(raw: string, input: string): Record<string, unknown> {
	const text = raw.trim();
	if (text === "") return {};
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new InputError(
			`${input}: not valid JSON (${error instanceof Error ? error.message : String(error)}).`,
		);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new InputError(`${input}: expected a JSON object, e.g. {"key": 1}.`);
	}
	return value as Record<string, unknown>;
}
