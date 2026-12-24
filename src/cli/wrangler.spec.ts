import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fakeCloud } from "../../test/fake-cloud.ts";
import { deployHub, wranglerVersion } from "./wrangler.ts";

describe("deployHub", () => {
	it("should say the package is broken when the hub bundle is missing", async () => {
		// Arrange
		const cloud = fakeCloud();
		const io = {
			stdout: () => {},
			stderr: () => {},
			env: {},
			signal: new AbortController().signal,
			pid: 1,
			platform: "linux" as const,
			exec: cloud.exec,
		};

		// Act
		const deploying = deployHub(
			io,
			{ name: "rly", accountId: "a" },
			{},
			new URL("file:///nowhere/"),
		);

		// Assert
		await expect(deploying).rejects.toThrow("this install of rly is missing the hub");
		expect(cloud.calls).toEqual([]);
	});
});

describe("wranglerVersion", () => {
	it("should be the wrangler the hub is built and tested with", () => {
		// Arrange
		const installed = JSON.parse(
			readFileSync(new URL("../../node_modules/wrangler/package.json", import.meta.url), "utf8"),
		) as { version: string };

		// Assert
		expect(wranglerVersion).toBe(installed.version);
	});
});
