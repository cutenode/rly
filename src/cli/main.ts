import { join } from "node:path";
import { Command, CommanderError } from "commander";
import { initLogger } from "evlog";
import { createFsDrain } from "evlog/fs";
import { TokenRefused } from "./client.ts";
import type { CliCommand, Context, GlobalFlags, Io } from "./command.ts";
import { commands } from "./commands/index.ts";
import { dirsFrom, readConfig, resolveConnection } from "./config.ts";
import { CliError, exitCodes, type ExitCode } from "./errors.ts";
import { formatLine } from "./format.ts";
import { makePrivateDir } from "./private.ts";
import { version } from "./version.ts";

const exitHelp = `
Exit codes:
  0    done, or wait found a match
  1    error, or doctor found a problem. \`fix\` says what to do
  2    bad flags or arguments
  124  wait timed out

Config: ~/.config/rly/config.json ({"hub": "...", "token": "..."}), or RLY_HUB and RLY_TOKEN.
New here, or setting this up for someone? Run: rly guide
`;

/** Runs rly with `argv` (no node or script path) and returns the exit code. */
export async function run(argv: string[], io: Io): Promise<ExitCode> {
	const dirs = dirsFrom(io.env);
	// Logs and the mirror's files go under here and name private repos, so only you can open
	// it. A folder that can't be made fails the mirror on its own, and leaves only logs unwritten.
	await makePrivateDir(dirs.state).catch(() => undefined);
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
		.option("--token <token>", "token (default: RLY_TOKEN or config.json)")
		.option("--json", "print JSON instead of text")
		.version(version)
		.addHelpText("after", exitHelp)
		.exitOverride()
		.configureOutput({ writeOut: io.stdout, writeErr: io.stderr });

	const register = (parent: Command, spec: CliCommand): void => {
		const command = spec
			.configure(parent.command(spec.name).description(spec.summary))
			.exitOverride();
		for (const sub of spec.subcommands ?? []) register(command, sub);
		const { run: runCommand } = spec;
		if (!runCommand) return;
		// commander passes the declared arguments, then the flags, then the command itself.
		command.action(async (...params: unknown[]) => {
			const self = params.at(-1) as Command;
			const globals = self.optsWithGlobals<GlobalFlags>();
			json = globals.json === true;
			const context: Context = {
				io,
				dirs,
				json,
				globals,
				connection: async () => resolveConnection(globals, io.env, await readConfig(dirs)),
				print: (line) => io.stdout(`${json ? JSON.stringify(line) : formatLine(line)}\n`),
				output: (value, text) => io.stdout(json ? `${JSON.stringify(value)}\n` : text),
				// stdout carries events and results, so status goes to stderr either way.
				status: (fields) => io.stderr(`${json ? JSON.stringify(fields) : fields.message}\n`),
			};
			exitCode = await runCommand(context, self.opts(), params.slice(0, -2) as string[]);
		});
	};
	for (const spec of commands) register(program, spec);

	try {
		await program.parseAsync(argv, { from: "user" });
		return exitCode;
	} catch (error) {
		if (error instanceof CommanderError) {
			const done = ["commander.helpDisplayed", "commander.help", "commander.version"].includes(
				error.code,
			);
			return done ? exitCodes.ok : exitCodes.usage;
		}
		let cliError =
			error instanceof CliError
				? error
				: new CliError(error instanceof Error ? error.message : String(error));
		if (cliError instanceof TokenRefused) {
			const config = await readConfig(dirs).catch(() => undefined);
			if (config?.owner?.hub === cliError.hub) cliError = cliError.forOwner();
		}
		io.stderr(describe(cliError, json));
		return cliError.exitCode;
	}
}

function describe(error: CliError, json: boolean): string {
	if (json) return `${JSON.stringify({ error: error.message, why: error.why, fix: error.fix })}\n`;
	return [
		`rly: ${error.message}`,
		error.why && `why: ${error.why}`,
		error.fix && `fix: ${error.fix}`,
	]
		.filter(Boolean)
		.join("\n")
		.concat("\n");
}
