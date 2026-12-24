import { defineCommand } from "../command.ts";
import { exitCodes } from "../errors.ts";
import { openStore } from "../prs/db.ts";
import { formatPrDetail } from "../prs/format.ts";
import { requirePr } from "../prs/query.ts";
import { parsePrRef } from "../prs/ref.ts";
import { warnIfStale } from "../prs/stale.ts";
import { withWorktrees } from "../prs/worktrees.ts";

export default defineCommand({
	name: "pr",
	summary: "show one pull request from the mirror's store, with CI on its head",
	configure: (command) => command.argument("<ref>", "owner/name#number"),
	async run(context, _flags, args) {
		const [text] = args as [string];
		const ref = parsePrRef(text);
		const db = await openStore(context.dirs);
		try {
			await warnIfStale(context);
			for (const pr of await withWorktrees(context, [requirePr(db, ref)])) {
				context.output(pr, formatPrDetail(pr));
			}
		} finally {
			db.close();
		}
		return exitCodes.ok;
	},
});
