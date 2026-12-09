import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lockMirror } from "./state.ts";

describe("lockMirror", () => {
	it("should always let exactly one of two racing mirrors in", async () => {
		for (let trial = 0; trial < 50; trial += 1) {
			// Arrange
			const root = await mkdtemp(join(tmpdir(), "rly-lock-"));
			const dirs = { config: join(root, "config"), state: join(root, "state") };

			// Act
			const results = await Promise.allSettled([
				lockMirror(dirs, () => {}),
				lockMirror(dirs, () => {}),
			]);
			const winners = results.filter((result) => result.status === "fulfilled");
			await Promise.all(winners.map((winner) => winner.value()));

			// Assert
			expect(winners).toHaveLength(1);
		}
	});
});
