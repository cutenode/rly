import { describe, expect, it } from "vitest";
import { exec, tail } from "./proc.ts";

describe("exec", () => {
	it("should pass stdin through and capture stdout, stderr and the exit code", async () => {
		// Act
		const result = await exec(
			process.execPath,
			[
				"-e",
				"process.stdin.on('data', (d) => { process.stdout.write(String(d).toUpperCase()); process.stderr.write('note'); process.exitCode = 3; })",
			],
			{ input: "secret", env: process.env },
		);

		// Assert
		expect(result).toEqual({ code: 3, stdout: "SECRET", stderr: "note" });
	});

	it("should report a program killed by a signal as exit 1", async () => {
		// Act
		const result = await exec(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"]);

		// Assert
		expect(result.code).toBe(1);
	});

	it("should survive a program that exits without reading its input", async () => {
		// Act
		const result = await exec(process.execPath, ["-e", "process.exit(4)"], {
			input: "x".repeat(16 * 1024 * 1024),
		});

		// Assert
		expect(result.code).toBe(4);
	});

	it("should exit 127 for a program that doesn't exist", async () => {
		// Act
		const result = await exec("rly-no-such-program", []);

		// Assert
		expect(result.code).toBe(127);
		expect(result.stderr).toContain("ENOENT");
	});
});

describe("tail", () => {
	it("should keep the last lines of stderr, or stdout when stderr is empty", () => {
		expect(tail({ code: 1, stdout: "", stderr: "a\nb\nc\n" }, 2)).toBe("b\nc");
		expect(tail({ code: 1, stdout: "out\n", stderr: "  " })).toBe("out");
	});
});
