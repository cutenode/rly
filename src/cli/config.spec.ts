import { describe, expect, it } from "vitest";
import { dirsFrom, resolveConnection } from "./config.ts";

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
