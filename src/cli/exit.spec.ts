import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";

const size = 1024 * 1024;

/** Runs a node child that writes `size` bytes to stdout, then exits the way `exit` says. */
async function bytesReadSlowly(exit: string): Promise<number> {
	const module = new URL("exit.ts", import.meta.url).href;
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { exitWhenFlushed } from ${JSON.stringify(module)};
			process.stdout.write("x".repeat(${size}));
			${exit};`,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	// A reader slower than the writer, like jq on a big document.
	child.stdout.pause();
	await sleep(300);
	let read = 0;
	child.stdout.on("data", (chunk: Buffer) => (read += chunk.length));
	child.stdout.resume();
	await new Promise((resolve) => child.on("close", resolve));
	return read;
}

describe("exitWhenFlushed", () => {
	it("should let a slow reader take everything written before the exit", async () => {
		// Act
		const read = await bytesReadSlowly("exitWhenFlushed(0)");

		// Assert
		expect(read).toBe(size);
	});
});
