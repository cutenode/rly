import { branchFromRef, type Payload, type SummaryFields } from "../events/summary.ts";

/** A branch, named with the repo it lives in: the base repo, or a fork. */
interface Head {
	headRepo: string;
	branch: string;
}

/**
 * Fills in pull request numbers GitHub leaves out, from pull requests seen on the
 * same branch of the same head repo, and learns new ones from events that name both.
 * Events whose head repo is unknown (a deleted fork, a job whose run the hub
 * never saw) are neither learned from nor filed.
 */
export function linkPullRequests(
	sql: SqlStorage,
	fields: SummaryFields,
	payload: unknown,
	now: number,
): number[] {
	const { repo, prs } = fields;
	if (repo === undefined) return prs;
	const head = headOf(sql, repo, fields.kind, payload, now);
	if (!head) return prs;
	if (prs.length === 0) return prsOn(sql, repo, head);
	const closed = fields.kind === "pull_request" && fields.action === "closed";
	for (const pr of prs) {
		if (closed) forget(sql, repo, head, pr);
		else learn(sql, repo, head, pr, now);
	}
	return prs;
}

function headOf(
	sql: SqlStorage,
	repo: string,
	kind: string,
	payload: unknown,
	now: number,
): Head | undefined {
	switch (kind) {
		case "pull_request":
		case "pull_request_review": {
			const { head } = (payload as Payload<"pull_request" | "pull_request_review">).pull_request;
			return head.repo ? { headRepo: head.repo.full_name, branch: head.ref } : undefined;
		}
		case "workflow_run": {
			const run = (payload as Payload<"workflow_run">).workflow_run;
			const headRepo = run.head_repository?.full_name;
			if (headRepo === undefined || !run.head_branch) return undefined;
			sql.exec(
				`INSERT INTO run_heads (repo, run_id, head_repo, seen_at) VALUES (?, ?, ?, ?)
				ON CONFLICT (repo, run_id) DO UPDATE SET seen_at = excluded.seen_at`,
				repo,
				run.id,
				headRepo,
				now,
			);
			return { headRepo, branch: run.head_branch };
		}
		case "workflow_job": {
			const job = (payload as Payload<"workflow_job">).workflow_job;
			const headRepo = sql
				.exec<{ head_repo: string }>(
					"SELECT head_repo FROM run_heads WHERE repo = ? AND run_id = ?",
					repo,
					job.run_id,
				)
				.toArray()[0]?.head_repo;
			return headRepo === undefined || !job.head_branch
				? undefined
				: { headRepo, branch: job.head_branch };
		}
		case "push": {
			const branch = branchFromRef((payload as Payload<"push">).ref);
			return branch === undefined ? undefined : { headRepo: repo, branch };
		}
		default:
			return undefined;
	}
}

function learn(sql: SqlStorage, repo: string, head: Head, pr: number, now: number): void {
	sql.exec(
		`INSERT INTO branch_prs (repo, head_repo, branch, pr, seen_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (repo, head_repo, branch, pr) DO UPDATE SET seen_at = excluded.seen_at`,
		repo,
		head.headRepo,
		head.branch,
		pr,
		now,
	);
}

function forget(sql: SqlStorage, repo: string, head: Head, pr: number): void {
	sql.exec(
		"DELETE FROM branch_prs WHERE repo = ? AND head_repo = ? AND branch = ? AND pr = ?",
		repo,
		head.headRepo,
		head.branch,
		pr,
	);
}

function prsOn(sql: SqlStorage, repo: string, head: Head): number[] {
	return sql
		.exec<{ pr: number }>(
			"SELECT pr FROM branch_prs WHERE repo = ? AND head_repo = ? AND branch = ? ORDER BY pr",
			repo,
			head.headRepo,
			head.branch,
		)
		.toArray()
		.map((row) => row.pr);
}
