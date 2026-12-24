#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { text as readAll } from "node:stream/consumers";
import { exitWhenFlushed } from "./exit.ts";
import { run } from "./main.ts";
import { exec } from "./proc.ts";

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
// Status lines are best effort. Sent to a file on a full disk, a failed write would
// otherwise end the process, mirror and all, and stderr works again once there's room.
process.stderr.on("error", () => undefined);

const code = await run(process.argv.slice(2), {
	stdout: (text) => process.stdout.write(text),
	stderr: (text) => process.stderr.write(text),
	env: process.env,
	signal: stop.signal,
	pid: process.pid,
	platform: process.platform,
	exec,
	...(!process.stdin.isTTY && { stdin: () => readAll(process.stdin) }),
	// Questions only when a person is at the terminal. Agents pass flags instead.
	...(process.stdin.isTTY && {
		prompt: async (question: string) => {
			const terminal = createInterface({ input: process.stdin, output: process.stderr });
			try {
				return await terminal.question(question);
			} finally {
				terminal.close();
			}
		},
	}),
});
exitWhenFlushed(code);
