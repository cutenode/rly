import { defineCommand } from "../command.ts";
import { exitCodes } from "../errors.ts";
import { openStore } from "../prs/db.ts";
import { formatPrDetail } from "../prs/format.ts";
import { setLink } from "../prs/links.ts";
import { requirePr } from "../prs/query.ts";
import { parsePrRef } from "../prs/ref.ts";
import { withWorktrees } from "../prs/worktrees.ts";

export default defineCommand<{ owner?: string; note?: string }>({
	name: "link",
	summary: "label a pull request in the store with who's on it and a note",
	configure: (command) =>
		command
			.argument("<ref>", "owner/name#number")
			.option("--owner <label>", "who's working on it, like a session name. Empty clears it")
			.option("--note <text>", "a note to keep with it. Empty clears it"),
	async run(context, flags, args) {
		const [text] = args as [string];
		const ref = parsePrRef(text);
		const db = await openStore(context.dirs);
		try {
			const before = requirePr(db, ref);
			setLink(db, before.repo, before.number, flags, new Date().toISOString());
			for (const pr of await withWorktrees(context, [requirePr(db, ref)])) {
				context.output(pr, formatPrDetail(pr));
			}
		} finally {
			db.close();
		}
		return exitCodes.ok;
	},
});
