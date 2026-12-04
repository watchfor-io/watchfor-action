// Bundles the action into dist/ (committed: GitHub runs it as is).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const result = await build({
	absWorkingDir: root,
	entryPoints: { index: "src/index.ts", post: "src/post-index.ts" },
	outdir: "dist",
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	splitting: false,
	minify: false,
	sourcemap: false,
	legalComments: "none",
	metafile: true,
	// Some CommonJS dependencies call require() for Node built-ins.
	banner: {
		js: 'import { createRequire as __wfCreateRequire } from "node:module";\nconst require = __wfCreateRequire(import.meta.url);',
	},
	logLevel: "warning",
});

// Third-party licenses of everything bundled, like ncc's licenses.txt.
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
	const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
	if (m) packages.set(m[1], join(root, "node_modules", m[1]));
}
const sections = [];
for (const [name, dir] of [...packages].sort(([a], [b]) =>
	a.localeCompare(b),
)) {
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	let text = "";
	for (const file of ["LICENSE", "LICENSE.md", "LICENSE.txt", "license"]) {
		try {
			text = readFileSync(join(dir, file), "utf8").trim();
			break;
		} catch {}
	}
	sections.push(`${name}@${pkg.version}\n${pkg.license ?? "UNKNOWN"}\n${text}`);
}
writeFileSync(join(root, "dist", "licenses.txt"), `${sections.join("\n\n")}\n`);
console.log(
	`dist/index.js, dist/post.js; ${packages.size} bundled packages: ${[...packages.keys()].join(", ")}`,
);
