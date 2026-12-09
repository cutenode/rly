import { readFile } from "node:fs/promises";
import { defineCommand } from "../command.ts";
import { exitCodes } from "../errors.ts";

/** guide.md ships at the package root, three folders up from both src/cli/commands and dist/cli/commands. */
export const guideFile = new URL("../../../guide.md", import.meta.url);

export default defineCommand({
	name: "guide",
	summary: "print the guide for agents: setup, joining, tail, wait, mirror, tokens and fixes",
	configure: (command) => command,
	async run(context) {
		const guide = await readFile(guideFile, "utf8");
		context.output({ guide }, guide);
		return exitCodes.ok;
	},
});
