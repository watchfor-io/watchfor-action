// Every REST operation the action calls must still be in WatchFor's public
// OpenAPI document. Runs weekly in CI, so an API change is noticed before
// a user's deploy is.
const SPEC =
	process.env.WATCHFOR_OPENAPI_URL ?? "https://watchfor.io/openapi.json";

const USED = [
	["get", "/plan"],
	["get", "/locations"],
	["get", "/monitors"],
	["post", "/monitors"],
	["get", "/monitors/{id}"],
	["patch", "/monitors/{id}"],
	["delete", "/monitors/{id}"],
	["post", "/monitors/{id}/check-now"],
	["get", "/monitors/{id}/checks"],
	["get", "/maintenance-windows"],
	["post", "/maintenance-windows"],
	["get", "/maintenance-windows/{id}"],
	["patch", "/maintenance-windows/{id}"],
	["post", "/maintenance-windows/{id}/complete"],
	["delete", "/maintenance-windows/{id}"],
	["get", "/diagnostics"],
	["post", "/diagnostics/{slug}"],
	["post", "/diagnostics/diagnose-target"],
];

// Request fields the action sends; a removed one would be a 400.
const FIELDS = {
	MaintenanceWindowCreate: [
		"name",
		"description",
		"startsAt",
		"durationMinutes",
		"monitorIds",
		"monitorTags",
		"recurrence",
		"suppressAlerts",
		"markMaintenance",
		"excludeFromSla",
	],
	MaintenanceWindowUpdate: ["enabled"],
	MonitorCreate: [
		"name",
		"type",
		"target",
		"interval",
		"locations",
		"tags",
		"description",
		"config",
	],
	MonitorUpdate: [
		"target",
		"interval",
		"tags",
		"locations",
		"description",
		"config",
	],
};

const res = await fetch(SPEC, {
	headers: { "User-Agent": "watchfor-action-contract" },
});
if (!res.ok) {
	console.error(`${SPEC}: HTTP ${res.status}`);
	process.exit(1);
}
const spec = await res.json();
const problems = [];
for (const [method, path] of USED) {
	const op = spec.paths?.[path]?.[method];
	if (!op) problems.push(`missing: ${method.toUpperCase()} ${path}`);
	else if (op.deprecated)
		problems.push(`deprecated: ${method.toUpperCase()} ${path}`);
}
for (const [schema, fields] of Object.entries(FIELDS)) {
	const props = spec.components?.schemas?.[schema]?.properties ?? {};
	for (const f of fields) {
		if (!(f in props)) problems.push(`missing field: ${schema}.${f}`);
	}
}
if (problems.length > 0) {
	for (const p of problems) console.error(p);
	process.exit(1);
}
console.log(
	`${USED.length} operations and ${Object.values(FIELDS).flat().length} request fields present in ${SPEC} (API ${spec.info?.version}).`,
);
