import { readConfig } from "../config.ts";
import { defineCommand } from "../command.ts";
import { exitCodes } from "../errors.ts";
import { list } from "../options.ts";
import { openStore } from "../prs/db.ts";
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
			const repos = flags.repo ?? hookedRepos(db, await readConfig(context.dirs));
			const results = await syncAll(db, context.io, repos);
			const text = results
				.map((result) => `${result.repo}: ${result.open} open, ${result.changed.length} changed\n`)
				.join("");
			context.output({ repos: results }, text || "no repos to sync. Pass --repo owner/name\n");
		} finally {
			db.close();
		}
		return exitCodes.ok;
	},
});
