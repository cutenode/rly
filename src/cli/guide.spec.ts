import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { makeHome, runCli } from "../../test/cli.ts";
import { commands } from "./commands/index.ts";
import { guideFile } from "./commands/guide.ts";

const noExec = () => Promise.reject(new Error("guide runs no programs"));

describe("rly guide", () => {
	it("should print the guide that ships in the package", async () => {
		// Act
		const result = await runCli(["guide"], { home: await makeHome(), exec: noExec });

		// Assert
		expect(result.code).toBe(0);
		expect(result.stdout).toBe(await readFile(guideFile, "utf8"));
	});

	it("should cover every command", async () => {
		// Arrange
		const guide = await readFile(guideFile, "utf8");

		// Act
		const missing = commands
			.filter((command) => !guide.includes(`rly ${command.name}`))
			.map((c) => c.name);

		// Assert
		expect(missing).toEqual([]);
	});
});
