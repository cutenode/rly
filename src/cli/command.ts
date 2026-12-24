import type { Command } from "commander";
import type { Connection, Dirs } from "./config.ts";
import type { ExitCode } from "./errors.ts";
import type { Line } from "./lines.ts";
import type { Disk } from "./mirror.ts";
import type { Exec } from "./proc.ts";

/** What a command can touch. Tests pass their own. */
export interface Io {
	stdout(text: string): void;
	stderr(text: string): void;
	env: NodeJS.ProcessEnv;
	/** Aborted on Ctrl-C or SIGTERM. */
	signal: AbortSignal;
	pid: number;
	/** Runs wrangler, gh and the like. */
	exec: Exec;
	/** Reads all of stdin. Missing when stdin is a terminal, so nothing typed is echoed. */
	stdin?: () => Promise<string>;
	/** Asks the person at the terminal. Missing when nobody is there to answer. */
	prompt?: (question: string) => Promise<string>;
	/** What the mirror writes events with. Missing means the real disk. */
	disk?: Disk;
	/** The platform rly runs on. Tests pick one, so macOS-only checks run everywhere. */
	platform: NodeJS.Platform;
}

/** The flags every command shares. */
export interface GlobalFlags {
	hub?: string;
	token?: string;
	json?: boolean;
}

export interface Context {
	io: Io;
	dirs: Dirs;
	json: boolean;
	globals: GlobalFlags;
	/** The hub and token from flags, environment or config. Throws when either is missing. */
	connection(): Promise<Connection>;
	/** Prints one event or resumed line: JSON with --json, readable text without. */
	print(line: Line): void;
	/** Prints a command's result to stdout: `value` as JSON with --json, `text` without. */
	output(value: unknown, text: string): void;
	/** Prints a status message to stderr: a JSON object with --json, its `message` without. */
	status(fields: { message: string } & Record<string, unknown>): void;
}

export interface CliCommand {
	name: string;
	summary: string;
	configure(command: Command): Command;
	/** Missing on a command that only groups subcommands. */
	run?(context: Context, flags: unknown, args: string[]): Promise<ExitCode>;
	subcommands?: readonly CliCommand[];
}

/**
 * Declares a command. Each lives in its own file in commands/, so adding one is
 * adding a file. `flags` is what commander parsed from the options `configure` added,
 * and `args` the positional arguments it declared.
 */
export function defineCommand<Flags>(spec: {
	name: string;
	summary: string;
	configure(command: Command): Command;
	run(context: Context, flags: Flags, args: string[]): Promise<ExitCode>;
}): CliCommand {
	return { ...spec, run: (context, flags, args) => spec.run(context, flags as Flags, args) };
}

/** Declares a command that groups others, like `rly tokens add`. */
export function defineGroup(spec: {
	name: string;
	summary: string;
	subcommands: readonly CliCommand[];
}): CliCommand {
	return { ...spec, configure: (command) => command };
}
