// Runs the CLI in-process for tests, with its own home folder and process boundary.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Io } from "../src/cli/command.ts";
import type { Exec } from "../src/cli/proc.ts";
import { run } from "../src/cli/main.ts";

export interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
	/** stdout as one JSON value. */
	json<T = unknown>(): T;
}

export interface CliHome {
	env: Record<string, string>;
	configDir: string;
	stateDir: string;
}

export async function makeHome(): Promise<CliHome> {
	const home = await mkdtemp(join(tmpdir(), "rly-home-"));
	const configHome = join(home, "config");
	const stateHome = join(home, "state");
	return {
		env: { HOME: home, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome },
		configDir: join(configHome, "rly"),
		stateDir: join(stateHome, "rly"),
	};
}

export async function runCli(
	argv: string[],
	options: {
		home: CliHome;
		exec: Exec;
		env?: Record<string, string>;
		prompt?: Io["prompt"];
		/** What's piped in. Missing means stdin is a terminal. */
		stdin?: string;
		signal?: AbortSignal;
		/** Defaults to linux, so checks that differ on macOS give the same result on every machine. */
		platform?: NodeJS.Platform;
	},
): Promise<CliResult> {
	let stdout = "";
	let stderr = "";
	const code = await run(argv, {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		env: { ...options.home.env, ...options.env },
		signal: options.signal ?? new AbortController().signal,
		pid: process.pid,
		exec: options.exec,
		platform: options.platform ?? "linux",
		...(options.prompt && { prompt: options.prompt }),
		...(options.stdin !== undefined && { stdin: async () => options.stdin as string }),
	});
	return { code, stdout, stderr, json: <T>() => JSON.parse(stdout) as T };
}
