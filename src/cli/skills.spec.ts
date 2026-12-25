import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { makeHome, runCli } from "../../test/cli.ts";
import type { CliCommand } from "./command.ts";
import { commands } from "./commands/index.ts";

// The Agent Skills in skills/ teach agents to run rly, so a flag they name that rly
// doesn't have would send every agent that reads them into a usage error.
const skillsDir = new URL("../../skills/", import.meta.url);
const noExec = () => Promise.reject(new Error("help runs no programs"));

async function skillDocs(): Promise<{ path: string; text: string }[]> {
	const paths = (await readdir(skillsDir, { recursive: true })).filter((path) =>
		path.endsWith(".md"),
	);
	return Promise.all(
		paths.map(async (path) => ({ path, text: await readFile(new URL(path, skillsDir), "utf8") })),
	);
}

/** The flags `rly <path> --help` lists, with the global ones. */
async function flagsOf(path: string[]): Promise<Set<string>> {
	const home = await makeHome();
	const help = await Promise.all(
		[[], path].map((argv) => runCli([...argv, "--help"], { home, exec: noExec })),
	);
	return new Set(help.flatMap((result) => result.stdout.match(/--[a-z][a-z-]*/g) ?? []));
}

/** Each `rly ...` command in the text: the subcommand path and the flags after it. */
function rlyCommands(text: string): { path: string[]; flags: string[] }[] {
	const joined = text.replaceAll("\\\n", " ");
	return [...joined.matchAll(/(?<![\w/@.-])rly ([^\n`|;&)<>]*)/g)].map((match) => {
		const words = (match[1] ?? "").split(" #")[0]?.split(/\s+/) ?? [];
		const path: string[] = [];
		let level: readonly CliCommand[] = commands;
		for (const word of words) {
			const next = level.find((command) => command.name === word);
			if (!next) break;
			path.push(word);
			level = next.subcommands ?? [];
		}
		const flags = words.filter((word) => word.startsWith("--")).map((flag) => flag.split("=")[0]);
		return { path, flags: flags.filter((flag): flag is string => flag !== undefined) };
	});
}

describe("skills", () => {
	it("should give each skill a name matching its folder and a description", async () => {
		// Arrange
		const folders = (await readdir(skillsDir, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);

		// Act
		const headers = await Promise.all(
			folders.map(async (folder) => {
				const text = await readFile(new URL(`${folder}/SKILL.md`, skillsDir), "utf8");
				const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
				return {
					folder,
					name: /^name: (.+)$/m.exec(front)?.[1],
					usable: /^description: Use when .+$/m.test(front),
				};
			}),
		);

		// Assert
		expect(folders.length).toBeGreaterThan(0);
		expect(headers).toEqual(folders.map((folder) => ({ folder, name: folder, usable: true })));
	});

	it("should only name flags rly has", async () => {
		// Arrange
		const docs = await skillDocs();
		const filterFlags = await flagsOf(["wait"]);

		// Act
		const unknown: string[] = [];
		for (const { path, text } of docs) {
			for (const command of rlyCommands(text)) {
				const known = await flagsOf(command.path);
				for (const flag of command.flags) {
					if (!known.has(flag)) unknown.push(`${path}: rly ${command.path.join(" ")} ${flag}`);
				}
			}
			// A filter written on its own, like `--repo o/n --pr 123`, is for tail and wait.
			for (const [, span] of text.matchAll(/`(--[^`]+)`/g)) {
				for (const flag of span?.match(/--[a-z][a-z-]*/g) ?? []) {
					if (!filterFlags.has(flag)) unknown.push(`${path}: ${flag}`);
				}
			}
		}

		// Assert
		expect(unknown).toEqual([]);
	});
});
