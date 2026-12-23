import { homedir } from "node:os";
import { join } from "node:path";
import type { Context, Io } from "../command.ts";
import { readConfig } from "../config.ts";
import type { PrView } from "./types.ts";

/** A checkout whose worktrees couldn't be read, and git's reason. */
export interface UnreadCheckout {
	repo: string;
	checkout: string;
	why: string;
}

/**
 * Fills in each pull request's local worktree: the one checked out on its branch, in the
 * checkout config's `local` names for its repo. One `git worktree list` per checkout.
 * A fork's branch can share a name with one of yours, so forks get none.
 */
export async function attachWorktrees(
	io: Io,
	local: Readonly<Record<string, string>> | undefined,
	prs: readonly PrView[],
): Promise<{ prs: PrView[]; unread: UnreadCheckout[] }> {
	const checkouts = new Map(
		Object.entries(local ?? {}).map(([repo, path]) => [repo.toLowerCase(), expandHome(io, path)]),
	);
	const wanted = new Set(
		prs.map((pr) => pr.repo.toLowerCase()).filter((repo) => checkouts.has(repo)),
	);
	const unread: UnreadCheckout[] = [];
	const byRepo = new Map<string, Map<string, string>>();
	for (const repo of wanted) {
		const checkout = checkouts.get(repo) ?? "";
		const result = await io.exec("git", ["worktree", "list", "--porcelain", "-z"], {
			cwd: checkout,
			env: io.env,
		});
		if (result.code === 0) byRepo.set(repo, worktreesByBranch(result.stdout));
		else unread.push({ repo, checkout, why: result.stderr.trim() });
	}
	return {
		prs: prs.map((pr) => {
			const worktree = pr.fork
				? undefined
				: byRepo.get(pr.repo.toLowerCase())?.get(pr.branch ?? "");
			return { ...pr, worktree: worktree ?? null };
		}),
		unread,
	};
}

/** `git worktree list --porcelain -z`: NUL after each field, and another after each worktree. */
function worktreesByBranch(text: string): Map<string, string> {
	const byBranch = new Map<string, string>();
	for (const block of text.split("\0\0")) {
		const fields = block.split("\0");
		const path = fields.find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
		const branch = fields
			.find((field) => field.startsWith("branch refs/heads/"))
			?.slice("branch refs/heads/".length);
		if (path && branch) byBranch.set(branch, path);
	}
	return byBranch;
}

function expandHome(io: Io, path: string): string {
	return path === "~" || path.startsWith("~/")
		? join(io.env.HOME ?? homedir(), path.slice(1))
		: path;
}

/** attachWorktrees with the checkouts from config, saying on stderr which it couldn't read. */
export async function withWorktrees(context: Context, prs: readonly PrView[]): Promise<PrView[]> {
	const { local } = await readConfig(context.dirs);
	const found = await attachWorktrees(context.io, local, prs);
	for (const each of found.unread) {
		context.status({
			message: `can't read the worktrees in ${each.checkout}: ${each.why}`,
			...each,
		});
	}
	return found.prs;
}
