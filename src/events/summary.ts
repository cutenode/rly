import type { EmitterWebhookEvent, EmitterWebhookEventName } from "@octokit/webhooks";

/** One line per GitHub delivery, shared by the hub, the wire and every file mirror writes. */
export interface EventSummary {
	/** Increasing per hub, never reused. Clients resume from the last one they saw. */
	seq: number;
	/** When the hub received the delivery, as an ISO timestamp. */
	at: string;
	/** GitHub's X-GitHub-Delivery id. Redeliveries keep the same id. */
	delivery: string;
	/** GitHub's X-GitHub-Event name, like `pull_request`. */
	kind: string;
	action?: string;
	/** `owner/name`. Missing for org-level and app-level events. */
	repo?: string;
	/** The org login, set only when the event has no repo. */
	org?: string;
	/** Pull request numbers this event belongs to. The hub fills it from branches it has seen when GitHub leaves it out. */
	prs: number[];
	issue?: number;
	sha?: string;
	branch?: string;
	/** The branch a pull request merges into. Only on pull_request events. */
	base?: string;
	/** Who opened the pull request. Only on pull_request events. */
	author?: string;
	/** Set when a pull request comes from another repo, like a fork. */
	fork?: boolean;
	/** The reviewer's standing in the repo, GitHub's author_association, like `MEMBER`. Only on pull_request_review events. */
	association?: string;
	/** The workflow file a run comes from, like `.github/workflows/ci.yml`. Only on workflow_run events. */
	workflow?: string;
	/** A title, a check or workflow name, or a tag. */
	name?: string;
	/** The id of the run, job, check, review or hook the event is about. */
	id?: number;
	status?: string;
	conclusion?: string;
	/** The runner a job ran on. Only on workflow_job events, and left out for a job no runner picked up. */
	runner?: string;
	url?: string;
	actor?: string;
}

/** What a kind's summarizer adds on top of the fields every event shares. */
export type KindFields = Partial<Omit<EventSummary, "seq" | "at" | "delivery" | "kind">>;

/** The summary before the hub assigns seq and time. */
export type SummaryFields = Omit<EventSummary, "seq" | "at" | "delivery">;

export type Payload<K extends EmitterWebhookEventName> = EmitterWebhookEvent<K>["payload"];

export interface KindSummarizer {
	kind: string;
	summarize(payload: unknown): KindFields;
}

/**
 * Declares a summarizer for one event kind. The hub only summarizes payloads whose
 * signature it has checked, so the payload is GitHub's and matches octokit's types
 * for the X-GitHub-Event it arrived with.
 */
export function defineKind<K extends EmitterWebhookEventName>(
	kind: K,
	summarize: (payload: Payload<K>) => KindFields,
): KindSummarizer {
	return { kind, summarize: (payload) => summarize(payload as Payload<K>) };
}

export function branchFromRef(ref: string): string | undefined {
	return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
}

/** Pull requests listed on a run or check, keeping only those into this repo. GitHub can list a fork's upstream PRs too. */
export function ownPullRequests(
	prs: readonly ({ number: number; base: { repo: { id: number } } } | null)[],
	repositoryId: number,
): number[] {
	return prs.flatMap((pr) => (pr && pr.base.repo.id === repositoryId ? [pr.number] : []));
}
