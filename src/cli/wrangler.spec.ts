import { describe, expect, it } from "vitest";
import { fakeCloud } from "../../test/fake-cloud.ts";
import { deployHub } from "./wrangler.ts";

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
		await expect(deploying).rejects.toThrow("this copy of rly has no hub bundle");
		expect(cloud.calls).toEqual([]);
	});
});
