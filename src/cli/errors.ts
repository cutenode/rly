/** Exit codes every command uses. They're in the README and `rly --help`. */
export const exitCodes = {
	ok: 0,
	/** Something went wrong: no config, the hub refused the token, a file couldn't be written. */
	error: 1,
	/** Bad flags or arguments. */
	usage: 2,
	/** `wait` ran out of time with no match. Same as coreutils' `timeout`. */
	timeout: 124,
} as const;

export type ExitCode = (typeof exitCodes)[keyof typeof exitCodes];

/** An error meant for the person or agent running rly: what happened, why, and what to do. */
export class CliError extends Error {
	readonly why: string | undefined;
	readonly fix: string | undefined;
	readonly exitCode: ExitCode;

	constructor(message: string, details: { why?: string; fix?: string; exitCode?: ExitCode } = {}) {
		super(message);
		this.name = "CliError";
		this.why = details.why;
		this.fix = details.fix;
		this.exitCode = details.exitCode ?? exitCodes.error;
	}
}
