import { join } from "node:path";
import { Command, CommanderError } from "commander";
import { initLogger } from "evlog";
import { createFsDrain } from "evlog/fs";
import type { Context, Io } from "./command.ts";
import { commands } from "./commands/index.ts";
import { dirsFrom, readConfig, resolveConnection } from "./config.ts";
import { CliError, exitCodes, type ExitCode } from "./errors.ts";
import { formatLine } from "./format.ts";

const exitHelp = `
Exit codes:
  0    done, or wait found a match
  1    error: no hub or token, the hub refused the token, a file couldn't be written
  2    bad flags or arguments
  124  wait timed out

Config: ~/.config/rly/config.json ({"hub": "...", "token": "..."}), or RLY_HUB and RLY_TOKEN.
`;

/** Runs rly with `argv` (no node or script path) and returns the exit code. */
export async function run(argv: string[], io: Io): Promise<ExitCode> {
	const dirs = dirsFrom(io.env);
	// Logs go to files for debugging, never to stdout, which carries events.
	initLogger({
		env: { service: "rly" },
		silent: true,
		pretty: false,
		drain: createFsDrain({ dir: join(dirs.state, "logs"), maxFiles: 7 }),
	});
	let json = argv.includes("--json");
	let exitCode: ExitCode = exitCodes.ok;
	const program = new Command("rly")
		.description("GitHub webhooks for local agents")
		.option("--hub <url>", "hub URL (default: RLY_HUB or config.json)")
		.option("--token <token>", "client token (default: RLY_TOKEN or config.json)")
		.option("--json", "print JSON lines instead of text")
		.addHelpText("after", exitHelp)
		.exitOverride()
		.configureOutput({ writeOut: io.stdout, writeErr: io.stderr });

	for (const spec of commands) {
		const command = program.command(spec.name).description(spec.summary).exitOverride();
		spec.configure(command).action(async (flags: unknown, self: Command) => {
			const globals = self.optsWithGlobals<{ hub?: string; token?: string; json?: boolean }>();
			json = globals.json === true;
			const context: Context = {
				io,
				dirs,
				json,
				connection: async () => resolveConnection(globals, io.env, await readConfig(dirs)),
				print: (line) => io.stdout(`${json ? JSON.stringify(line) : formatLine(line)}\n`),
				// stdout only ever carries events, so status goes to stderr either way.
				status: (fields) => io.stderr(`${json ? JSON.stringify(fields) : fields.message}\n`),
			};
			exitCode = await spec.run(context, flags);
		});
	}

	try {
		await program.parseAsync(argv, { from: "user" });
		return exitCode;
	} catch (error) {
		if (error instanceof CommanderError) {
			const done = error.code === "commander.helpDisplayed" || error.code === "commander.help";
			return done ? exitCodes.ok : exitCodes.usage;
		}
		const cliError =
			error instanceof CliError
				? error
				: new CliError(error instanceof Error ? error.message : String(error));
		io.stderr(describe(cliError, json));
		return cliError.exitCode;
	}
}

function describe(error: CliError, json: boolean): string {
	if (json) return `${JSON.stringify({ error: error.message, why: error.why, fix: error.fix })}\n`;
	return [`rly: ${error.message}`, error.why, error.fix && `fix: ${error.fix}`]
		.filter(Boolean)
		.join("\n")
		.concat("\n");
}
