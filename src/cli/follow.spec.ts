import { appendFile, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { follow } from "./follow.ts";

let stop: AbortController;
beforeEach(() => {
	stop = new AbortController();
});
afterEach(() => stop.abort());

describe("follow", () => {
	it("should yield lines appended after the offset, joining a line split across writes", async () => {
		// Arrange
		const file = join(await mkdtemp(join(tmpdir(), "rly-follow-")), "all.jsonl");
		await writeFile(file, "old\n");
		const lines = follow(file, 4, stop.signal, 5);

		// Act
		await appendFile(file, "first\nsec");
		const first = await lines.next();
		await appendFile(file, "ond é\n");
		const second = await lines.next();

		// Assert
		expect([first.value, second.value]).toEqual(["first", "second é"]);
	});

	it("should wait for the file to appear and follow it when it's rotated", async () => {
		// Arrange
		const file = join(await mkdtemp(join(tmpdir(), "rly-follow-")), "all.jsonl");
		const lines = follow(file, 0, stop.signal, 5);

		// Act
		await writeFile(file, "before\n");
		const before = await lines.next();
		await rename(file, `${file}.1`);
		await writeFile(file, "after\n");
		const after = await lines.next();

		// Assert
		expect([before.value, after.value]).toEqual(["before", "after"]);
	});

	it("should end when stopped", async () => {
		// Arrange
		const local = new AbortController();
		const lines = follow(join(tmpdir(), "rly-never-there.jsonl"), 0, local.signal, 5);

		// Act
		const pending = lines.next();
		local.abort();

		// Assert
		expect(await pending).toEqual({ value: undefined, done: true });
	});
});
