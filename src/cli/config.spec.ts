import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configFile, dirsFrom, readConfig, resolveConnection } from "./config.ts";

describe("readConfig", () => {
	it.each([
		["isn't JSON", "{ not json", "JSON"],
		["doesn't fit the schema", '{"hub": 42}', "hub"],
	])("should name the file and how to fix it when it %s", async (_case, text, why) => {
		// Arrange
		const dirs = dirsFrom({ HOME: await mkdtemp(join(tmpdir(), "rly-config-")) });
		await mkdir(dirs.config, { recursive: true });
		await writeFile(configFile(dirs), text);

		// Act
		const reading = readConfig(dirs);

		// Assert
		await expect(reading).rejects.toMatchObject({
			message: `${configFile(dirs)} isn't a valid rly config`,
			why: expect.stringContaining(why),
			fix: "Fix the file, or delete it and run `rly setup` again",
		});
	});
});

describe("dirsFrom", () => {
	it("should use ~/.config and ~/.local/state without XDG variables", () => {
		expect(dirsFrom({ HOME: "/home/bnb" })).toEqual({
			config: "/home/bnb/.config/rly",
			state: "/home/bnb/.local/state/rly",
		});
	});
});

describe("resolveConnection", () => {
	it("should prefer flags, then the environment, then config.json", () => {
		// Arrange
		const config = { hub: "https://config.example", token: "rly_config" };
		const env = { RLY_HUB: "https://env.example/" };

		// Act
		const fromEnv = resolveConnection({}, env, config);
		const fromFlags = resolveConnection(
			{ hub: "https://flag.example", token: "rly_flag" },
			env,
			config,
		);

		// Assert
		expect(fromEnv).toEqual({ hub: "https://env.example", token: "rly_config" });
		expect(fromFlags).toEqual({ hub: "https://flag.example", token: "rly_flag" });
	});

	it("should name the token when only it is missing", () => {
		expect(() => resolveConnection({ hub: "https://hub.example" }, {}, {})).toThrow(
			"no token configured",
		);
	});
});
