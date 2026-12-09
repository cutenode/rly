import { spawn } from "node:child_process";
import { dirname, join } from "node:path";

export interface ProcResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface ExecOptions {
	/** Where the program runs. Never the folder rly was started from, whose config could steer it. */
	cwd: string;
	/** Written to stdin, then closed. Secrets go here, never in arguments other processes can see. */
	input?: string;
	env?: NodeJS.ProcessEnv;
}

/** Runs a program to the end and captures its output. Tests pass a fake. */
export type Exec = (
	command: string,
	args: readonly string[],
	options: ExecOptions,
) => Promise<ProcResult>;

/**
 * What to spawn for `command` on `platform`. On Windows npx is a .cmd shim, which Node
 * only starts through a shell, so there it runs as npm's own npx script under this node.
 */
export function resolveCommand(
	command: string,
	args: readonly string[],
	platform: NodeJS.Platform = process.platform,
	node = process.execPath,
): { command: string; args: readonly string[] } {
	if (platform !== "win32" || command !== "npx") return { command, args };
	const npx = join(dirname(node), "node_modules", "npm", "bin", "npx-cli.js");
	return { command: node, args: [npx, ...args] };
}

/** An Exec for `platform`. A program that can't start exits 127, as in a shell. */
export function makeExec(
	platform: NodeJS.Platform = process.platform,
	node = process.execPath,
): Exec {
	return (command, args, options) =>
		new Promise((resolve) => {
			const resolved = resolveCommand(command, args, platform, node);
			const child = spawn(resolved.command, resolved.args, {
				cwd: options.cwd,
				env: options.env,
				stdio: "pipe",
			});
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
}

export const exec = makeExec();

/** The last few lines of a failed program's output, for an error's `why`. */
export function tail(result: ProcResult, lines = 5): string {
	return (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-lines).join("\n");
}
