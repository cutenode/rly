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
// Only reviews that decide count, so comments can't push a decision out of the first page.
const reviewFields = `pageInfo { hasNextPage endCursor }
	nodes { databaseId state authorAssociation author { login } }`;
const reviewStates = "states: [APPROVED, CHANGES_REQUESTED, DISMISSED]";
const suiteFields = `pageInfo { hasNextPage endCursor }
	nodes {
		databaseId status conclusion app { name }
		workflowRun { databaseId url workflow { name } file { path } }
	}`;

const openPrsQuery = `query($owner: String!, $name: String!, $endCursor: String) {
	repository(owner: $owner, name: $name) {
		pullRequests(states: OPEN, first: 50, after: $endCursor) {
			pageInfo { hasNextPage endCursor }
			nodes {
				number title url headRefName baseRefName headRefOid isCrossRepository
				author { login }
				reviews(first: 100, ${reviewStates}) { ${reviewFields} }
				commits(last: 1) { nodes { commit { oid checkSuites(first: 100) { ${suiteFields} } } } }
			}
		}
	}
}`;

// For the rare pull request with more than a page of either. gh pages through them.
const reviewsQuery = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
	repository(owner: $owner, name: $name) {
		pullRequest(number: $number) { reviews(first: 100, after: $endCursor, ${reviewStates}) { ${reviewFields} } }
	}
}`;
const suitesQuery = `query($owner: String!, $name: String!, $oid: GitObjectID!, $endCursor: String) {
	repository(owner: $owner, name: $name) {
		object(oid: $oid) { ... on Commit { checkSuites(first: 100, after: $endCursor) { ${suiteFields} } } }
	}
}`;

const login = v.nullable(v.object({ login: v.string() }));

const reviewSchema = v.object({
	databaseId: v.number(),
	state: v.string(),
	authorAssociation: v.string(),
	author: login,
});

const suiteSchema = v.object({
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
});

/** One page of a connection: whether there's more, and its nodes. */
const pageOf = <T extends v.GenericSchema>(node: T) =>
	v.object({ pageInfo: v.object({ hasNextPage: v.boolean() }), nodes: v.array(node) });

const openPrSchema = v.object({
	number: v.number(),
	title: v.string(),
	url: v.string(),
	headRefName: v.string(),
	baseRefName: v.string(),
	headRefOid: v.string(),
	isCrossRepository: v.boolean(),
	author: login,
	reviews: pageOf(reviewSchema),
	commits: v.object({
		// An open pull request always has a last commit.
		nodes: v.tuple([
			v.object({ commit: v.object({ oid: v.string(), checkSuites: pageOf(suiteSchema) }) }),
		]),
	}),
});

type OpenPr = v.InferOutput<typeof openPrSchema>;
type Review = v.InferOutput<typeof reviewSchema>;
type Suite = v.InferOutput<typeof suiteSchema>;

/** A pull request's decisive reviews, and its last commit with that commit's suites. */
interface Complete {
	reviews: Review[];
	commit: { oid: string; suites: Suite[] };
}

/** `gh api graphql --paginate --slurp` answers with every page in an array. */
const openPrPagesSchema = v.array(
	v.object({
		data: v.object({
			repository: v.object({ pullRequests: v.object({ nodes: v.array(openPrSchema) }) }),
		}),
	}),
);
const reviewPagesSchema = v.array(
	v.object({
		data: v.object({
			repository: v.object({ pullRequest: v.object({ reviews: pageOf(reviewSchema) }) }),
		}),
	}),
);
const suitePagesSchema = v.array(
	v.object({
		data: v.object({
			repository: v.object({ object: v.object({ checkSuites: pageOf(suiteSchema) }) }),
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
	const read: { pr: OpenPr; more: Complete }[] = [];
	for (const pr of listed) read.push({ pr, more: await complete(io, repo, pr) });
	const at = now.toISOString();
	const base = { seq: 0, at, delivery: "sync", kind: "pull_request", repo } as const;
	const changed: Transition[] = [];
	const record = (transition: Transition | undefined) => transition && changed.push(transition);
	transaction(db, () => {
		for (const { pr, more } of read) {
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
			for (const event of reviewsAndChecks(pr.number, more)) fold(db, { ...base, ...event });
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

/** A pull request's reviews and its last commit's suites, every page of them. */
async function complete(io: Io, repo: string, pr: OpenPr): Promise<Complete> {
	const [owner, name] = repo.split("/") as [string, string];
	const query = (text: string, ...fields: string[]) =>
		ghJson(io, repo, [
			"api",
			"graphql",
			"--paginate",
			"--slurp",
			"-f",
			`query=${text}`,
			"-f",
			`owner=${owner}`,
			"-f",
			`name=${name}`,
			...fields,
		]);
	const reviews = pr.reviews.pageInfo.hasNextPage
		? v
				.parse(reviewPagesSchema, await query(reviewsQuery, "-F", `number=${pr.number}`))
				.flatMap((page) => page.data.repository.pullRequest.reviews.nodes)
		: pr.reviews.nodes;
	const [{ commit: last }] = pr.commits.nodes;
	const suites = last.checkSuites.pageInfo.hasNextPage
		? v
				.parse(suitePagesSchema, await query(suitesQuery, "-f", `oid=${last.oid}`))
				.flatMap((page) => page.data.repository.object.checkSuites.nodes)
		: last.checkSuites.nodes;
	return { reviews, commit: { oid: last.oid, suites } };
}

/**
 * Reviews and check suites as the events that would have reported them, the suites under
 * the commit GitHub gave them for. Only completed suites of other apps count, since GitHub
 * only sends those.
 */
function reviewsAndChecks(
	number: number,
	{ reviews, commit }: Complete,
): Omit<EventSummary, "seq" | "at" | "delivery" | "repo">[] {
	const prs = [number];
	const reviewEvents = reviews.map((review) => ({
		kind: "pull_request_review",
		prs,
		id: review.databaseId,
		status: review.state.toLowerCase(),
		association: review.authorAssociation,
		...(review.author && { actor: review.author.login }),
	}));
	const checks = commit.suites.flatMap((suite) => {
		const status = suite.status.toLowerCase();
		const conclusion = suite.conclusion?.toLowerCase();
		const result = { prs, sha: commit.oid, status, ...(conclusion && { conclusion }) };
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
	return [...reviewEvents, ...checks];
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
