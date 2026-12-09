import type { Command } from "commander";
import type { Connection, Dirs } from "./config.ts";
import type { ExitCode } from "./errors.ts";
import type { Line } from "./lines.ts";

/** What a command can touch. Tests pass their own. */
export interface Io {
	stdout(text: string): void;
	stderr(text: string): void;
	env: NodeJS.ProcessEnv;
	/** Aborted on Ctrl-C or SIGTERM. */
	signal: AbortSignal;
	pid: number;
}

export interface Context {
	io: Io;
	dirs: Dirs;
	json: boolean;
	/** The hub and token from flags, environment or config. Throws when either is missing. */
	connection(): Promise<Connection>;
	/** Prints one event or resumed line: JSON with --json, readable text without. */
	print(line: Line): void;
	/** Prints a status message to stderr: a JSON object with --json, its `message` without. */
	status(fields: { message: string } & Record<string, unknown>): void;
}

export interface CliCommand {
	name: string;
	summary: string;
	configure(command: Command): Command;
	run(context: Context, flags: unknown): Promise<ExitCode>;
}

/**
 * Declares a command. Each lives in its own file in commands/, so adding one is
 * adding a file. `flags` is what commander parsed from the options `configure` added.
 */
export function defineCommand<Flags>(spec: {
	name: string;
	summary: string;
	configure(command: Command): Command;
	run(context: Context, flags: Flags): Promise<ExitCode>;
}): CliCommand {
	return { ...spec, run: (context, flags) => spec.run(context, flags as Flags) };
}
