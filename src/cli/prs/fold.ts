import type { DatabaseSync } from "node:sqlite";
import type { EventSummary } from "../../events/summary.ts";
import type { PrState, Transition } from "./types.ts";

/** The kinds the store folds. The rest only go to the event files. */
export const foldedKinds: ReadonlySet<string> = new Set([
	"pull_request",
	"pull_request_review",
	"workflow_run",
	"check_suite",
	"merge_group",
]);

// GitHub Actions makes one check suite per workflow run, all with this name, so its
// workflow runs say the same thing with the workflow's own name.
const actionsApp = "GitHub Actions";

/**
 * Folds one event into the store. Each row keeps the hub time of what it last heard, and
 * an older event never overwrites a newer one, so replays and repeats change nothing.
 * Returns the pull request's state change, if this event made one.
 */
export function fold(db: DatabaseSync, event: EventSummary): Transition | undefined {
	const { repo } = event;
	const number = event.prs[0];
	if (repo === undefined) return undefined;
	switch (event.kind) {
		case "pull_request":
			return number === undefined ? undefined : foldPullRequest(db, repo, number, event);
		case "pull_request_review":
			if (number !== undefined && event.id !== undefined && event.status !== undefined) {
				db.prepare(
					`INSERT INTO reviews (repo, id, number, reviewer, association, state, at)
					VALUES (?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT (repo, id) DO UPDATE SET state = excluded.state, at = excluded.at,
						reviewer = COALESCE(reviewer, excluded.reviewer),
						association = COALESCE(excluded.association, association)
					WHERE excluded.at >= reviews.at`,
				).run(
					repo,
					event.id,
					number,
					// Whoever dismisses a review isn't its reviewer.
					event.action === "dismissed" ? null : (event.actor ?? null),
					event.association ?? null,
					event.status,
					event.at,
				);
			}
			return undefined;
		case "workflow_run":
		case "check_suite":
			if (event.sha === undefined || event.name === undefined) return undefined;
			if (event.kind === "check_suite" && event.name === actionsApp) return undefined;
			db.prepare(
				`INSERT INTO checks (repo, sha, kind, key, name, workflow, id, status, conclusion, url, at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (repo, sha, kind, key) DO UPDATE SET name = excluded.name, id = excluded.id,
					status = excluded.status, conclusion = excluded.conclusion, url = excluded.url,
					at = excluded.at
				WHERE excluded.at >= checks.at`,
			).run(
				repo,
				event.sha,
				event.kind,
				checkKey(event),
				event.name,
				event.workflow ?? null,
				event.id ?? null,
				event.status ?? null,
				event.conclusion ?? null,
				event.url ?? null,
				event.at,
			);
			return undefined;
		case "merge_group":
			if (number === undefined) return undefined;
			setQueue(
				db,
				repo,
				number,
				event.action === "checks_requested" ? "queued" : (event.status ?? "left"),
				event.sha ?? null,
			);
			return undefined;
		default:
			return undefined;
	}
}

/**
 * Which earlier check this one replaces: only an earlier attempt of the same run or suite,
 * whose id a re-run keeps. Runs of one workflow file can be for a push or another pull
 * request, so every other run keeps its own row, and any failure among them counts.
 */
function checkKey(event: EventSummary): string {
	return event.id === undefined ? `name:${event.name}` : `id:${event.id}`;
}

function foldPullRequest(
	db: DatabaseSync,
	repo: string,
	number: number,
	event: EventSummary,
): Transition | undefined {
	const before = db
		.prepare("SELECT state, updated_at FROM prs WHERE repo = ? AND number = ?")
		.get(repo, number) as { state: PrState; updated_at: string } | undefined;
	if (before && before.updated_at > event.at) return undefined;
	const state: PrState =
		event.status === "merged" ? "merged" : event.status === "closed" ? "closed" : "open";
	// Hubs from before author, base and fork were summarized send none of them, so no author
	// means fork is unknown. A fork said outright stays one, author or not.
	const fork = event.fork === true ? 1 : event.author === undefined ? null : 0;
	const queue =
		event.action === "enqueued" ? "queued" : event.action === "dequeued" ? "dequeued" : null;
	db.prepare(
		`INSERT INTO prs (repo, number, title, author, branch, base, head, fork, state, merged_at, url,
			queue_status, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?, ?, ?, ?)
		ON CONFLICT (repo, number) DO UPDATE SET
			title = COALESCE(excluded.title, title),
			author = COALESCE(excluded.author, author),
			branch = COALESCE(excluded.branch, branch),
			base = COALESCE(excluded.base, base),
			head = COALESCE(excluded.head, head),
			fork = COALESCE(?, fork),
			state = excluded.state,
			merged_at = COALESCE(merged_at, excluded.merged_at),
			url = COALESCE(excluded.url, url),
			queue_status = COALESCE(excluded.queue_status, queue_status),
			updated_at = excluded.updated_at`,
	).run(
		repo,
		number,
		event.name ?? null,
		event.author ?? null,
		event.branch ?? null,
		event.base ?? null,
		event.sha ?? null,
		fork,
		state,
		state === "merged" ? event.at : null,
		event.url ?? null,
		queue,
		event.at,
		fork,
	);
	return before?.state === state
		? undefined
		: { repo, number, from: before?.state ?? null, to: state };
}

function setQueue(
	db: DatabaseSync,
	repo: string,
	number: number,
	status: string,
	sha: string | null,
): void {
	db.prepare(
		"UPDATE prs SET queue_status = ?, queue_sha = COALESCE(?, queue_sha) WHERE repo = ? AND number = ?",
	).run(status, sha, repo, number);
}

/** Closed pull requests are kept this long after their last event, then dropped. */
export const keepClosedMs = 30 * 24 * 60 * 60 * 1000;
/** Checks on commits no open pull request points at are kept this long. */
export const keepChecksMs = 7 * 24 * 60 * 60 * 1000;

/** Drops what nobody will ask about again, so the store stays small. Returns how many rows went. */
export function prune(db: DatabaseSync, now: number): number {
	const closedBefore = new Date(now - keepClosedMs).toISOString();
	const checksBefore = new Date(now - keepChecksMs).toISOString();
	const prs = db
		.prepare("DELETE FROM prs WHERE state != 'open' AND updated_at < ?")
		.run(closedBefore).changes;
	const reviews = db
		.prepare(
			`DELETE FROM reviews WHERE at < ? AND NOT EXISTS
			(SELECT 1 FROM prs WHERE prs.repo = reviews.repo AND prs.number = reviews.number)`,
		)
		.run(checksBefore).changes;
	const checks = db
		.prepare(
			`DELETE FROM checks WHERE at < ? AND NOT EXISTS (SELECT 1 FROM prs WHERE prs.repo = checks.repo
			AND prs.state = 'open' AND (prs.head = checks.sha OR prs.queue_sha = checks.sha))`,
		)
		.run(checksBefore).changes;
	// A link goes with its pull request.
	const links = db
		.prepare(
			`DELETE FROM links WHERE NOT EXISTS
			(SELECT 1 FROM prs WHERE prs.repo = links.repo AND prs.number = links.number)`,
		)
		.run().changes;
	return Number(prs) + Number(reviews) + Number(checks) + Number(links);
}
