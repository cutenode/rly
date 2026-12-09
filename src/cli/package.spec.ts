import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// test/build.ts builds dist before the tests, so this is what `npm publish` would send.
const packed = JSON.parse(
	execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" }),
) as { files: { path: string }[] }[];
const files = packed[0]?.files.map((file) => file.path) ?? [];
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
	bin: Record<string, string>;
};

describe("the published package", () => {
	it("should carry the CLI, the hub bundle setup deploys, and the guide", () => {
		expect(files).toEqual(
			expect.arrayContaining([
				...Object.values(pkg.bin),
				"dist/cli/main.js",
				"dist/events/kinds/index.js",
				"dist/hub/worker.js",
				"dist/hub/wrangler.json",
				"guide.md",
				"README.md",
				"LICENSE",
				"package.json",
			]),
		);
	});

	it("should leave out sources, tests, specs and source maps", () => {
		expect(
			files.filter((path) => /(^src\/|^test\/|^scripts\/|\.spec\.|\.map$|\.ts$)/.test(path)),
		).toEqual([]);
	});
});
