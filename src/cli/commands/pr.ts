import { defineCommand } from "../command.ts";
import { CliError, exitCodes } from "../errors.ts";
import { plain } from "../format.ts";
import { openStore } from "../prs/db.ts";
import { formatPr } from "../prs/format.ts";
import { getPr } from "../prs/query.ts";
import { parsePrRef } from "../prs/ref.ts";
import { warnIfStale } from "../prs/stale.ts";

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
			const pr = getPr(db, ref.repo, ref.number);
			if (!pr) {
				throw new CliError(`no ${ref.repo}#${ref.number} in the store`, {
					why: "No event for it reached the mirror, or it closed over 30 days ago",
					fix: "Run `rly sync` to read open pull requests from GitHub",
				});
			}
			const checks = (pr.ci?.checks ?? [])
				.map((check) =>
					plain(
						`  ${check.name} ${check.conclusion ?? check.status ?? ""} ${check.url ?? ""}`,
					).trimEnd(),
				)
				.join("\n");
			context.output(pr, `${formatPr(pr)}\n${checks && `${checks}\n`}`);
		} finally {
			db.close();
		}
		return exitCodes.ok;
	},
});
