/** Where a pull request stands. */
export type PrState = "open" | "merged" | "closed";

export const prStates: readonly PrState[] = ["open", "merged", "closed"];

/** What the reviews add up to: the latest approval or change request of each owner, member or collaborator. */
export type ReviewDecision = "approved" | "changes_requested";

/** One workflow run, or another app's check suite, on a commit. The latest of each workflow file or app wins. */
export interface CheckView {
	kind: "workflow_run" | "check_suite";
	name: string;
	/** The workflow file, for a workflow run from a hub that sends it. */
	workflow: string | null;
	status: string | null;
	conclusion: string | null;
	url: string | null;
	at: string;
}

/** What the checks on one commit add up to. Null when none have reported. */
export type CiState = "success" | "failure" | "pending";

export interface CiView {
	sha: string;
	state: CiState | null;
	checks: CheckView[];
}

/** One pull request, as `rly pr` and `rly prs` print it. */
export interface PrView {
	repo: string;
	number: number;
	title: string | null;
	author: string | null;
	branch: string | null;
	base: string | null;
	head: string | null;
	/** From another repo, like a fork, so a local branch of the same name isn't its. */
	fork: boolean;
	state: PrState;
	mergedAt: string | null;
	url: string | null;
	reviewDecision: ReviewDecision | null;
	/** The merge queue: `queued`, or why it left (`merged`, `dequeued`, `invalidated`). */
	queue: { status: string; sha: string | null; ci: CiView | null } | null;
	/** Checks on the current head. */
	ci: CiView | null;
	/** When the store last heard about this pull request. */
	updatedAt: string;
}

/** A pull request's state changing, as an event or a sync found it. */
export interface Transition {
	repo: string;
	number: number;
	from: PrState | null;
	to: PrState;
}
