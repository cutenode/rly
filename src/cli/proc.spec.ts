import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exec, makeExec, resolveCommand, tail } from "./proc.ts";

const cwd = tmpdir();

describe("exec", () => {
	it("should pass stdin through and capture stdout, stderr and the exit code", async () => {
		// Act
		const result = await exec(
			process.execPath,
			[
				"-e",
				"process.stdin.on('data', (d) => { process.stdout.write(String(d).toUpperCase()); process.stderr.write('note'); process.exitCode = 3; })",
			],
			{ cwd, input: "secret", env: process.env },
		);

		// Assert
		expect(result).toEqual({ code: 3, stdout: "SECRET", stderr: "note" });
	});

	it("should report a program killed by a signal as exit 1", async () => {
		// Act
		const result = await exec(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"], {
			cwd,
		});

		// Assert
		expect(result.code).toBe(1);
	});

	it("should survive a program that exits without reading its input", async () => {
		// Act
		const result = await exec(process.execPath, ["-e", "process.exit(4)"], {
			cwd,
			input: "x".repeat(16 * 1024 * 1024),
		});

		// Assert
		expect(result.code).toBe(4);
	});

	it("should exit 127 for a program that doesn't exist", async () => {
		// Act
		const result = await exec("rly-no-such-program", [], { cwd });

		// Assert
		expect(result.code).toBe(127);
		expect(result.stderr).toContain("ENOENT");
	});
});

describe("running npx", () => {
	it("should run npm's npx script under node on Windows, in the folder it's given", async () => {
		// Arrange
		const nodeDir = await mkdtemp(join(tmpdir(), "rly-node-"));
		const node = join(nodeDir, "node.exe");
		await symlink(process.execPath, node);
		const bin = join(nodeDir, "node_modules", "npm", "bin");
		await mkdir(bin, { recursive: true });
		await writeFile(
			join(bin, "npx-cli.js"),
			"process.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }))",
		);
		const folder = await mkdtemp(join(tmpdir(), "rly-cwd-"));

		// Act
		const result = await makeExec("win32", node)("npx", ["--yes", "wrangler@4", "whoami"], {
			cwd: folder,
		});

		// Assert
		expect(JSON.parse(result.stdout)).toEqual({
			args: ["--yes", "wrangler@4", "whoami"],
			cwd: await realpath(folder),
		});
	});

	it("should spawn npx itself everywhere else, and other programs as they are", () => {
		expect(resolveCommand("npx", ["-v"], "linux")).toEqual({ command: "npx", args: ["-v"] });
		expect(resolveCommand("npx", ["-v"], "darwin")).toEqual({ command: "npx", args: ["-v"] });
		expect(resolveCommand("gh", ["api"], "win32")).toEqual({ command: "gh", args: ["api"] });
	});
});

describe("tail", () => {
	it("should keep the last lines of stderr, or stdout when stderr is empty", () => {
		expect(tail({ code: 1, stdout: "", stderr: "a\nb\nc\n" }, 2)).toBe("b\nc");
		expect(tail({ code: 1, stdout: "out\n", stderr: "  " })).toBe("out");
	});
});
