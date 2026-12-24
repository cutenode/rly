import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { createLogger } from "evlog";
import type { Io } from "../command.ts";
import type { Config } from "../config.ts";
import { tail } from "../proc.ts";
import { getPr } from "./query.ts";
import type { Reaction, Transition } from "./types.ts";
import { attachWorktrees, checkoutOf } from "./worktrees.ts";

/**
 * Runs config's `on` command for each pull request the store saw open that just merged or
 * closed, one at a time and only once ever per pull request and event, across every process
 * sharing the store. rly deletes nothing itself: the command does, and checks first that
 * it's safe to.
 */
export async function react(
	db: DatabaseSync,
	io: Io,
	config: Config,
	transitions: readonly Transition[],
): Promise<Reaction[]> {
	const ran: Reaction[] = [];
	for (const { repo, number, from, to } of transitions) {
		if (from !== "open" || to === "open") continue;
		const command = config.on?.[to];
		const pr = getPr(db, repo, number);
		// Only what the store now holds counts, so a transition it never made runs nothing.
		if (!command || pr?.state !== to) continue;
		// Claimed before it starts, so a crash mid-run leaves it run rather than due again.
		const claimed = db
			.prepare(
				`INSERT INTO reactions (repo, number, event, command, started_at) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT DO NOTHING`,
			)
			.run(repo, number, to, command, new Date().toISOString()).changes;
		if (claimed === 0) continue;
		const { prs } = await attachWorktrees(io, config.local, [pr]);
		const result = await io.exec("sh", ["-c", command], {
			cwd: io.env.HOME ?? homedir(),
			env: {
				...io.env,
				RLY_EVENT: to,
				RLY_REPO: repo,
				RLY_PR: String(number),
				RLY_BRANCH: pr.branch ?? "",
				RLY_HEAD: pr.head ?? "",
				RLY_WORKTREE: prs[0]?.worktree ?? "",
				RLY_CHECKOUT: checkoutOf(io, config.local, repo) ?? "",
			},
		});
		db.prepare(
			"UPDATE reactions SET code = ?, finished_at = ? WHERE repo = ? AND number = ? AND event = ?",
		).run(result.code, new Date().toISOString(), repo, number, to);
		const reaction: Reaction = {
			repo,
			number,
			event: to,
			code: result.code,
			...(result.code === 0 ? {} : { why: tail(result) }),
		};
		createLogger({ reaction }).emit();
		ran.push(reaction);
	}
	return ran;
}
