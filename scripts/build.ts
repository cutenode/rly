// Builds the package into a clean dist: the CLI with tsc, and the hub bundled by wrangler,
// so `rly setup` deploys it with `wrangler deploy --no-bundle` and never needs the
// TypeScript sources or esbuild.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const root = new URL("../", import.meta.url);
const outdir = new URL("dist/hub/", root);

rmSync(new URL("dist/", root), { recursive: true, force: true });
execFileSync("node_modules/.bin/tsc", ["-p", "tsconfig.build.json"], {
	cwd: root,
	stdio: "inherit",
});
execFileSync(
	"node_modules/.bin/wrangler",
	["deploy", "--dry-run", "--outdir", fileURLToPath(outdir), "--config", "wrangler.jsonc"],
	{
		cwd: root,
		stdio: ["ignore", "ignore", "inherit"],
		env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
	},
);
// wrangler leaves a README about the dry run there. The package doesn't need it.
rmSync(new URL("README.md", outdir), { force: true });

const { $schema: _schema, ...config } = parse(
	readFileSync(new URL("wrangler.jsonc", root), "utf8"),
) as Record<string, unknown>;
writeFileSync(
	new URL("wrangler.json", outdir),
	`${JSON.stringify({ ...config, main: "worker.js" }, null, "\t")}\n`,
);
