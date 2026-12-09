import { spawn } from "node:child_process";

export interface ProcResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface ExecOptions {
	/** Written to stdin, then closed. Secrets go here, never in arguments other processes can see. */
	input?: string;
	env?: NodeJS.ProcessEnv;
}

/** Runs a program to the end and captures its output. Tests pass a fake. */
export type Exec = (
	command: string,
	args: readonly string[],
	options?: ExecOptions,
) => Promise<ProcResult>;

/** A program that can't start exits 127, as in a shell. */
export const exec: Exec = (command, args, options = {}) =>
	new Promise((resolve) => {
		const child = spawn(command, args, { env: options.env, stdio: "pipe" });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		child.on("error", (error) => resolve({ code: 127, stdout, stderr: error.message }));
		child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
		// A program that exits without reading stdin closes the pipe under us. Its exit code says enough.
		child.stdin.on("error", () => undefined);
		child.stdin.end(options.input ?? "");
	});

/** The last few lines of a failed program's output, for an error's `why`. */
export function tail(result: ProcResult, lines = 5): string {
	return (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-lines).join("\n");
}
