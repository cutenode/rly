import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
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

	it("should finish the old file before following a rotation", async () => {
		// Arrange
		const file = join(await mkdtemp(join(tmpdir(), "rly-follow-")), "all.jsonl");
		await writeFile(file, "first\n");
		const lines = follow(file, 0, stop.signal, 5);
		const first = await lines.next();
		await appendFile(file, "unread\n");

		// Act
		await rename(file, `${file}.1`);
		await writeFile(file, "after\n");
		const rest = [await lines.next(), await lines.next()];

		// Assert
		expect([first.value, ...rest.map((line) => line.value)]).toEqual(["first", "unread", "after"]);
	});

	it("should start a file over when it was rotated before it was opened", async () => {
		// Arrange
		const file = join(await mkdtemp(join(tmpdir(), "rly-follow-")), "all.jsonl");
		await writeFile(file, "new\n");

		// Act
		const lines = follow(file, 1000, stop.signal, 5);
		const line = await lines.next();

		// Assert
		expect(line.value).toBe("new");
	});

	it("should pick a file back up after it was deleted and written again", async () => {
		// Arrange
		const file = join(await mkdtemp(join(tmpdir(), "rly-follow-")), "all.jsonl");
		await writeFile(file, "one\n");
		const lines = follow(file, 0, stop.signal, 5);
		await lines.next();

		// Act
		await rm(file);
		await sleep(30);
		await writeFile(file, "two\n");
		const next = await lines.next();

		// Assert
		expect(next.value).toBe("two");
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
