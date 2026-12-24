/** Where a pull request stands. */
export type PrState = "open" | "merged" | "closed";

export const prStates: readonly PrState[] = ["open", "merged", "closed"];

/** What the reviews add up to: the latest approval or change request of each owner, member or collaborator. */
export type ReviewDecision = "approved" | "changes_requested";

/** One workflow run, or another app's check suite, on a commit. A re-run replaces its earlier attempt. */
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
	/** Who's on it and why, from `rly link`. */
	link: PrLink | null;
	/** The local worktree on its branch, in the checkout config's `local` names for its repo. */
	worktree: string | null;
	/** When the store last heard about this pull request. */
	updatedAt: string;
}

/** A label `rly link` keeps with a pull request. */
export interface PrLink {
	/** Who's working on it, like a session name. */
	owner: string | null;
	note: string | null;
}

/** How one of config's `on` commands ended. */
export interface Reaction {
	repo: string;
	number: number;
	event: Exclude<PrState, "open">;
	code: number;
	/** The end of its output, when it failed. */
	why?: string;
}

/** A pull request's state changing, as an event or a sync found it. */
export interface Transition {
	repo: string;
	number: number;
	from: PrState | null;
	to: PrState;
}
