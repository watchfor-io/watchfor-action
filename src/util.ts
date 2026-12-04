/** Errors in the workflow's own inputs: printed as they are, no stack. */
export class InputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InputError";
	}
}

/**
 * A list input. One item per line; a single line may also be
 * comma-separated. Names that contain a comma go one per line.
 */
export function parseList(raw: string): string[] {
	const text = raw.trim();
	if (text === "") return [];
	const parts = text.includes("\n") ? text.split(/\r?\n/) : text.split(",");
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of parts) {
		const item = part.trim();
		if (item === "" || item.startsWith("#") || seen.has(item)) continue;
		seen.add(item);
		out.push(item);
	}
	return out;
}

/**
 * A duration in whole minutes: `45` (minutes), `45m`, `2h`, `1h30m`, `1d`.
 */
export function parseDurationMinutes(raw: string, input: string): number {
	const text = raw.trim().toLowerCase().replace(/\s+/g, "");
	if (/^\d+$/.test(text)) return Number(text);
	const re = /(\d+)(d|h|m)/g;
	let total = 0;
	let consumed = 0;
	for (const m of text.matchAll(re)) {
		const n = Number(m[1]);
		total += m[2] === "d" ? n * 1440 : m[2] === "h" ? n * 60 : n;
		consumed += m[0].length;
	}
	if (text === "" || consumed !== text.length) {
		throw new InputError(
			`${input}: "${raw}" is not a duration. Use minutes (30), or units: 30m, 2h, 1h30m, 1d.`,
		);
	}
	return total;
}

export function parseBoolean(raw: string, input: string): boolean {
	const text = raw.trim().toLowerCase();
	if (["true", "yes", "1", "on"].includes(text)) return true;
	if (["false", "no", "0", "off"].includes(text)) return false;
	throw new InputError(`${input}: expected true or false, got "${raw}".`);
}

export const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
	return UUID_RE.test(value);
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cuts a string to `max` characters, ending with an ellipsis when cut. */
export function truncate(value: string, max: number): string {
	if (value.length <= max) return value;
	return `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** The hostname of an absolute URL, or the value unchanged when it is
 *  not one (a bare host, host:port, an IP). */
export function hostOf(value: string): string {
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
	try {
		const host = new URL(value).hostname;
		// URL keeps IPv6 brackets; the API wants the bare address.
		return host.replace(/^\[(.*)\]$/, "$1");
	} catch {
		return value;
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
