import { defineCommand } from "../command.ts";
import { CliError, exitCodes } from "../errors.ts";
import { list } from "../options.ts";
import { openStore } from "../prs/db.ts";
import { formatPr } from "../prs/format.ts";
import { listPrs } from "../prs/query.ts";
import { warnIfStale } from "../prs/stale.ts";
import { withWorktrees } from "../prs/worktrees.ts";
import { prStates, type PrState } from "../prs/types.ts";

export default defineCommand<{ repo?: string[]; state?: string[] }>({
	name: "prs",
	summary: "list pull requests from the mirror's store, with CI on each head",
	configure: (command) =>
		command
			.option("--repo <pattern>", "owner/name, owner/* or *, comma-separated or repeated", list)
			.option(
				"--state <state>",
				"open, merged, closed or all, comma-separated (default: open)",
				list,
			),
	async run(context, flags) {
		const states = parseStates(flags.state ?? ["open"]);
		const db = await openStore(context.dirs);
		try {
			await warnIfStale(context);
			const prs = await withWorktrees(context, listPrs(db, { repos: flags.repo ?? [], states }));
			context.output(prs, prs.map((pr) => `${formatPr(pr)}\n`).join(""));
		} finally {
			db.close();
		}
		return exitCodes.ok;
	},
});

function parseStates(values: readonly string[]): PrState[] {
	if (values.includes("all")) return [];
	return values.map((value) => {
		const state = prStates.find((known) => known === value);
		if (!state) {
			throw new CliError(`"${value}" isn't a pull request state`, {
				fix: "Use open, merged, closed or all",
				exitCode: exitCodes.usage,
			});
		}
		return state;
	});
}
