import type { DatabaseSync } from "node:sqlite";
import { repoMatches } from "../../events/filter.ts";
import { CliError } from "../errors.ts";
import { getLink } from "./links.ts";
import type { PrRef } from "./ref.ts";
import type { CheckView, CiState, CiView, PrState, PrView, ReviewDecision } from "./types.ts";

interface PrRow {
	repo: string;
	number: number;
	title: string | null;
	author: string | null;
	branch: string | null;
	base: string | null;
	head: string | null;
	fork: number;
	state: PrState;
	merged_at: string | null;
	url: string | null;
	queue_status: string | null;
	queue_sha: string | null;
	updated_at: string;
}

export interface PrQuery {
	/** `owner/name`, `owner/*` or `*`. Empty means every repo. */
	repos: readonly string[];
	/** Empty means every state. */
	states: readonly PrState[];
}

export function listPrs(db: DatabaseSync, query: PrQuery): PrView[] {
	const rows = db.prepare("SELECT * FROM prs ORDER BY repo, number").all() as unknown as PrRow[];
	return rows
		.filter((row) => query.states.length === 0 || query.states.includes(row.state))
		.filter(
			(row) => query.repos.length === 0 || query.repos.some((repo) => repoMatches(repo, row.repo)),
		)
		.map((row) => view(db, row));
}

export function getPr(db: DatabaseSync, repo: string, number: number): PrView | undefined {
	const row = db
		.prepare("SELECT * FROM prs WHERE repo = ? COLLATE NOCASE AND number = ?")
		.get(repo, number) as PrRow | undefined;
	return row && view(db, row);
}

function view(db: DatabaseSync, row: PrRow): PrView {
	return {
		repo: row.repo,
		number: row.number,
		title: row.title,
		author: row.author,
		branch: row.branch,
		base: row.base,
		head: row.head,
		fork: row.fork === 1,
		state: row.state,
		mergedAt: row.merged_at,
		url: row.url,
		reviewDecision: reviewDecision(db, row),
		queue:
			row.queue_status === null
				? null
				: { status: row.queue_status, sha: row.queue_sha, ci: ci(db, row.repo, row.queue_sha) },
		ci: ci(db, row.repo, row.head),
		link: getLink(db, row.repo, row.number),
		// Only a caller that can run git fills this in, with attachWorktrees.
		worktree: null,
		updatedAt: row.updated_at,
	};
}

/**
 * Like GitHub's: each reviewer's latest approval or change request counts, a dismissal
 * takes theirs back, and comments change nothing. Only owners, members and collaborators
 * count, since anyone can approve on GitHub. Reviews from hubs that didn't send standing
 * count for nothing.
 */
function reviewDecision(db: DatabaseSync, row: PrRow): ReviewDecision | null {
	const latest = db
		.prepare(
			`SELECT state FROM (
				SELECT state, ROW_NUMBER() OVER (PARTITION BY reviewer ORDER BY at DESC, id DESC) AS rank
				FROM reviews
				WHERE repo = ? AND number = ? AND reviewer IS NOT NULL
					AND association IN ('OWNER', 'MEMBER', 'COLLABORATOR')
					AND state IN ('approved', 'changes_requested', 'dismissed')
			) WHERE rank = 1`,
		)
		.all(row.repo, row.number) as unknown as { state: string }[];
	const states = new Set(latest.map((review) => review.state));
	if (states.has("changes_requested")) return "changes_requested";
	return states.has("approved") ? "approved" : null;
}

const failing = new Set([
	"failure",
	"timed_out",
	"startup_failure",
	"cancelled",
	"action_required",
	"stale",
]);

function ci(db: DatabaseSync, repo: string, sha: string | null): CiView | null {
	if (sha === null) return null;
	const checks = db
		.prepare(
			`SELECT kind, name, workflow, status, conclusion, url, at FROM checks
			WHERE repo = ? AND sha = ? ORDER BY kind DESC, name, workflow, id`,
		)
		.all(repo, sha) as unknown as CheckView[];
	return { sha, state: ciState(checks), checks };
}

function ciState(checks: readonly CheckView[]): CiState | null {
	if (checks.length === 0) return null;
	if (checks.some((check) => failing.has(check.conclusion ?? ""))) return "failure";
	return checks.every((check) => check.status === "completed") ? "success" : "pending";
}

/** getPr for a command: a pull request missing from the store is an error saying why. */
export function requirePr(db: DatabaseSync, ref: PrRef): PrView {
	const pr = getPr(db, ref.repo, ref.number);
	if (pr) return pr;
	throw new CliError(`no ${ref.repo}#${ref.number} in the store`, {
		why: "No event for it reached the mirror, or it closed over 30 days ago",
		fix: "Run `rly sync` to read open pull requests from GitHub",
	});
}
