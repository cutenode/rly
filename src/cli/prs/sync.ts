import type { DatabaseSync } from "node:sqlite";
import * as v from "valibot";
import { repoMatches } from "../../events/filter.ts";
import type { EventSummary } from "../../events/summary.ts";
import type { Io } from "../command.ts";
import type { Config } from "../config.ts";
import { CliError } from "../errors.ts";
import { runGh } from "../github.ts";
import { tail } from "../proc.ts";
import { transaction } from "./db.ts";
import { fold } from "./fold.ts";
import type { PrState, Transition } from "./types.ts";

// Only what the store keeps, all on the pull request itself, so it's one small query a repo.
const openPrSchema = v.array(
	v.object({
		number: v.number(),
		title: v.string(),
		author: v.object({ login: v.string() }),
		headRefName: v.string(),
		baseRefName: v.string(),
		headRefOid: v.string(),
		isCrossRepository: v.boolean(),
		url: v.string(),
	}),
);

const closedPrSchema = v.object({
	state: v.picklist(["OPEN", "MERGED", "CLOSED"]),
	mergedAt: v.nullable(v.string()),
	headRefOid: v.string(),
});

export interface RepoSync {
	repo: string;
	/** Open pull requests GitHub listed. */
	open: number;
	/** State changes the store had missed. */
	changed: Transition[];
}

/**
 * The repos to resync: those named in config, and for `owner/*` ones, each repo of that
 * owner the store has seen.
 */
export function hookedRepos(db: DatabaseSync, config: Config): string[] {
	const seen = (db.prepare("SELECT DISTINCT repo FROM prs").all() as { repo: string }[]).map(
		(row) => row.repo,
	);
	const patterns = config.owner?.repos ?? [];
	const named = patterns.filter((pattern) => !pattern.includes("*"));
	const wildcards = patterns.filter((pattern) => pattern.includes("*"));
	const matched = seen.filter(
		(repo) => wildcards.length === 0 || wildcards.some((pattern) => repoMatches(pattern, repo)),
	);
	return [...new Set([...named, ...matched])].toSorted();
}

/**
 * Rereads a repo's open pull requests from GitHub, for when events may be gone. A pull
 * request the store thinks is open that GitHub no longer lists gets one more lookup.
 */
export async function syncRepo(
	db: DatabaseSync,
	io: Io,
	repo: string,
	now = new Date(),
): Promise<RepoSync> {
	const fields = "number,title,author,headRefName,baseRefName,headRefOid,isCrossRepository,url";
	const listed = v.parse(
		openPrSchema,
		await ghJson(io, repo, [
			"pr",
			"list",
			"--repo",
			repo,
			"--state",
			"open",
			"--limit",
			"1000",
			"--json",
			fields,
		]),
	);
	const at = now.toISOString();
	const base = { seq: 0, at, delivery: "sync", kind: "pull_request", repo } as const;
	const changed: Transition[] = [];
	const record = (transition: Transition | undefined) => transition && changed.push(transition);
	transaction(db, () => {
		for (const pr of listed) {
			record(
				fold(db, {
					...base,
					prs: [pr.number],
					name: pr.title,
					author: pr.author.login,
					branch: pr.headRefName,
					base: pr.baseRefName,
					sha: pr.headRefOid,
					fork: pr.isCrossRepository,
					status: "open",
					url: pr.url,
				}),
			);
		}
	});
	const open = new Set(listed.map((pr) => pr.number));
	const stale = (
		db.prepare("SELECT number FROM prs WHERE repo = ? AND state = 'open'").all(repo) as {
			number: number;
		}[]
	).filter((row) => !open.has(row.number));
	for (const { number } of stale) {
		const pr = v.parse(
			closedPrSchema,
			await ghJson(io, repo, [
				"pr",
				"view",
				String(number),
				"--repo",
				repo,
				"--json",
				"state,mergedAt,headRefOid",
			]),
		);
		const state = pr.state.toLowerCase() as PrState;
		const event: EventSummary = { ...base, prs: [number], sha: pr.headRefOid, status: state };
		transaction(db, () => {
			record(fold(db, event));
			if (pr.mergedAt !== null) {
				db.prepare("UPDATE prs SET merged_at = ? WHERE repo = ? AND number = ?").run(
					pr.mergedAt,
					repo,
					number,
				);
			}
		});
	}
	return { repo, open: listed.length, changed };
}

async function ghJson(io: Io, repo: string, args: string[]): Promise<unknown> {
	const result = await runGh(io, args);
	if (result.code === 0) return JSON.parse(result.stdout) as unknown;
	throw new CliError(`gh couldn't read ${repo}'s pull requests`, {
		why: tail(result, 2),
		fix: "Check `gh auth status` can see the repo, then run `rly sync` again",
	});
}

/** Resyncs each repo in turn. Stops at the first gh failure, since the next would fail the same way. */
export async function syncAll(
	db: DatabaseSync,
	io: Io,
	repos: readonly string[],
): Promise<RepoSync[]> {
	const results: RepoSync[] = [];
	for (const repo of repos) results.push(await syncRepo(db, io, repo));
	return results;
}
