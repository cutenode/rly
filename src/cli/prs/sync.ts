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

// What the store keeps of each open pull request, its reviews and its head's checks, in
// one query a repo: events lost while no mirror ran leave the store short of all three.
const openPrsQuery = `query($owner: String!, $name: String!, $endCursor: String) {
	repository(owner: $owner, name: $name) {
		pullRequests(states: OPEN, first: 50, after: $endCursor) {
			pageInfo { hasNextPage endCursor }
			nodes {
				number title url headRefName baseRefName headRefOid isCrossRepository
				author { login }
				reviews(last: 100) { nodes { databaseId state authorAssociation author { login } } }
				commits(last: 1) { nodes { commit { checkSuites(first: 100) { nodes {
					databaseId status conclusion app { name }
					workflowRun { databaseId url workflow { name } file { path } }
				} } } } }
			}
		}
	}
}`;

const login = v.nullable(v.object({ login: v.string() }));

const openPrSchema = v.object({
	number: v.number(),
	title: v.string(),
	url: v.string(),
	headRefName: v.string(),
	baseRefName: v.string(),
	headRefOid: v.string(),
	isCrossRepository: v.boolean(),
	author: login,
	reviews: v.object({
		nodes: v.array(
			v.object({
				databaseId: v.number(),
				state: v.string(),
				authorAssociation: v.string(),
				author: login,
			}),
		),
	}),
	commits: v.object({
		nodes: v.array(
			v.object({
				commit: v.object({
					checkSuites: v.object({
						nodes: v.array(
							v.object({
								databaseId: v.number(),
								status: v.string(),
								conclusion: v.nullable(v.string()),
								app: v.nullable(v.object({ name: v.string() })),
								workflowRun: v.nullable(
									v.object({
										databaseId: v.number(),
										url: v.string(),
										workflow: v.object({ name: v.string() }),
										file: v.nullable(v.object({ path: v.string() })),
									}),
								),
							}),
						),
					}),
				}),
			}),
		),
	}),
});

type OpenPr = v.InferOutput<typeof openPrSchema>;

/** `gh api graphql --paginate --slurp` answers with every page in an array. */
const openPrPagesSchema = v.array(
	v.object({
		data: v.object({
			repository: v.object({ pullRequests: v.object({ nodes: v.array(openPrSchema) }) }),
		}),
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
	const [owner, name] = repo.split("/") as [string, string];
	const pages = v.parse(
		openPrPagesSchema,
		await ghJson(io, repo, [
			"api",
			"graphql",
			"--paginate",
			"--slurp",
			"-f",
			`query=${openPrsQuery}`,
			"-f",
			`owner=${owner}`,
			"-f",
			`name=${name}`,
		]),
	);
	const listed = pages.flatMap((page) => page.data.repository.pullRequests.nodes);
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
					...(pr.author && { author: pr.author.login }),
					branch: pr.headRefName,
					base: pr.baseRefName,
					sha: pr.headRefOid,
					fork: pr.isCrossRepository,
					status: "open",
					url: pr.url,
				}),
			);
			for (const event of reviewsAndChecks(pr)) fold(db, { ...base, ...event });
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

/**
 * A pull request's reviews and its head's check suites, as the events that would have
 * reported them. Only completed suites of other apps count, since GitHub only sends those.
 */
function reviewsAndChecks(pr: OpenPr): Omit<EventSummary, "seq" | "at" | "delivery" | "repo">[] {
	const prs = [pr.number];
	const reviews = pr.reviews.nodes
		// A pending review is a draft only its author sees.
		.filter((review) => review.state !== "PENDING")
		.map((review) => ({
			kind: "pull_request_review",
			prs,
			id: review.databaseId,
			status: review.state.toLowerCase(),
			association: review.authorAssociation,
			...(review.author && { actor: review.author.login }),
		}));
	const suites = pr.commits.nodes.flatMap((node) => node.commit.checkSuites.nodes);
	const checks = suites.flatMap((suite) => {
		const status = suite.status.toLowerCase();
		const conclusion = suite.conclusion?.toLowerCase();
		const result = { prs, sha: pr.headRefOid, status, ...(conclusion && { conclusion }) };
		const run = suite.workflowRun;
		if (run) {
			return [
				{
					...result,
					kind: "workflow_run",
					id: run.databaseId,
					name: run.workflow.name,
					...(run.file && { workflow: run.file.path }),
					url: run.url,
				},
			];
		}
		if (status !== "completed" || !suite.app) return [];
		return [{ ...result, kind: "check_suite", id: suite.databaseId, name: suite.app.name }];
	});
	return [...reviews, ...checks];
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
