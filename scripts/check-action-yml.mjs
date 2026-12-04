// action.yml and the code agree: every input the code reads is declared,
// every declared input is read, every output set is declared, and the
// branding uses values the Marketplace accepts.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const yml = readFileSync(join(root, "action.yml"), "utf8");

function section(name) {
	const m = new RegExp(`^${name}:\\n((?:  .*\\n|\\n)*)`, "m").exec(yml);
	if (!m) throw new Error(`action.yml has no ${name}: section`);
	return [...m[1].matchAll(/^ {2}([a-z][a-z0-9-]*):/gm)].map((x) => x[1]);
}

const inputs = new Set(section("inputs"));
const outputs = new Set(section("outputs"));
const src = readdirSync(join(root, "src"))
	.filter((f) => f.endsWith(".ts"))
	.map((f) => readFileSync(join(root, "src", f), "utf8"))
	.join("\n");
const read = new Set(
	[...src.matchAll(/(?:read|getInput)\("([a-z-]+)"\)/g)].map((m) => m[1]),
);
const set = new Set(
	[...src.matchAll(/setOutput\(\s*"([a-z-]+)"/g)].map((m) => m[1]),
);

const problems = [];
for (const i of read)
	if (!inputs.has(i)) problems.push(`input read but not declared: ${i}`);
for (const i of inputs)
	if (!read.has(i)) problems.push(`input declared but never read: ${i}`);
for (const o of set)
	if (!outputs.has(o)) problems.push(`output set but not declared: ${o}`);
for (const o of outputs)
	if (!set.has(o)) problems.push(`output declared but never set: ${o}`);

const COLORS = [
	"white",
	"black",
	"yellow",
	"blue",
	"green",
	"orange",
	"red",
	"purple",
	"gray-dark",
];
const color = /^\s+color:\s*(\S+)/m.exec(yml)?.[1];
const icon = /^\s+icon:\s*(\S+)/m.exec(yml)?.[1];
if (!COLORS.includes(color))
	problems.push(`branding.color ${color} is not one of ${COLORS.join(", ")}`);
if (!icon) problems.push("branding.icon is missing");
if (!/^ {2}using: node24$/m.test(yml))
	problems.push("runs.using should be node24");
const name = /^name:\s*(.+)$/m.exec(yml)?.[1] ?? "";
if (name.length > 0 && name.length > 50)
	problems.push("name is long for a Marketplace listing");
const description = /^description:\s*(.+)$/m.exec(yml)?.[1] ?? "";
if (description.length > 125)
	problems.push(
		`description is ${description.length} characters; the Marketplace shows 125`,
	);

if (problems.length > 0) {
	for (const p of problems) console.error(p);
	process.exit(1);
}
console.log(
	`action.yml: ${inputs.size} inputs, ${outputs.size} outputs, branding ${icon}/${color} — consistent with src/.`,
);
