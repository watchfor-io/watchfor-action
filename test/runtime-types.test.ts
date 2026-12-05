import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The action runs on the Node version named in action.yml (`using: nodeNN`).
// @types/node must describe that same major version: newer typings would let
// code call APIs the runner's Node doesn't have, and it would only fail at
// run time in a user's workflow. Bump both together.
const actionYml = readFileSync(
	new URL("../action.yml", import.meta.url),
	"utf8",
);
const pkg = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { devDependencies?: Record<string, string> };

describe("runtime and typings", () => {
	it("@types/node major matches the action's Node runtime", () => {
		const runtime = actionYml.match(/^\s*using:\s*node(\d+)\s*$/m)?.[1];
		const types = pkg.devDependencies?.["@types/node"]?.match(/(\d+)\./)?.[1];
		expect(runtime, "action.yml runs.using").toBeDefined();
		expect(types, "package.json devDependencies @types/node").toBeDefined();
		expect(types).toBe(runtime);
	});

	it("Dependabot never proposes a major @types/node bump on its own", () => {
		const dependabot = readFileSync(
			new URL("../.github/dependabot.yml", import.meta.url),
			"utf8",
		);
		expect(dependabot).toMatch(
			/dependency-name:\s*"@types\/node"[\s\S]*?version-update:semver-major/,
		);
	});
});
