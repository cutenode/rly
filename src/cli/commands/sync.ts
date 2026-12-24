import { readConfig } from "../config.ts";
import { defineCommand } from "../command.ts";
import { exitCodes } from "../errors.ts";
import { list } from "../options.ts";
import { openStore } from "../prs/db.ts";
import { react } from "../prs/reactions.ts";
import { hookedRepos, syncAll } from "../prs/sync.ts";

export default defineCommand<{ repo?: string[] }>({
	name: "sync",
	summary: "reread open pull requests and their heads from GitHub into the store",
	configure: (command) =>
		command.option(
			"--repo <repo>",
			"owner/name, comma-separated or repeated (default: the hooked repos)",
			list,
		),
	async run(context, flags) {
		const db = await openStore(context.dirs);
		try {
			const config = await readConfig(context.dirs);
			const repos = flags.repo ?? hookedRepos(db, config);
			const results = await syncAll(db, context.io, repos);
			// A merge or close only this sync found gets its `on` command here, since no event will.
			const reactions = await react(
				db,
				context.io,
				config,
				results.flatMap((result) => result.changed),
			);
			const text = [
				...results.map(
					(result) => `${result.repo}: ${result.open} open, ${result.changed.length} changed\n`,
				),
				...reactions.map(
					(each) => `${each.repo}#${each.number}: on ${each.event} exited ${each.code}\n`,
				),
			].join("");
			context.output(
				{ repos: results, reactions },
				text || "no repos to sync. Pass --repo owner/name\n",
			);
		} finally {
			db.close();
		}
		return exitCodes.ok;
	},
});
