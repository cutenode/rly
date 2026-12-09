import type { EventSummary } from "./summary.ts";

/**
 * A repo pattern is `owner/name`, `owner/*` or `*`, compared case-insensitively
 * because GitHub treats names that way.
 */
export function repoMatches(pattern: string, repo: string): boolean {
	const wanted = pattern.toLowerCase();
	const actual = repo.toLowerCase();
	if (wanted === "*") return true;
	if (wanted.endsWith("/*")) return actual.startsWith(wanted.slice(0, -1));
	return wanted === actual;
}

/**
 * Whether a token scoped to `patterns` may see an event. Org-level events count
 * for `owner/*`; events with neither repo nor org only for `*`.
 */
export function inScope(
	patterns: readonly string[],
	event: Pick<EventSummary, "repo" | "org">,
): boolean {
	const target = event.repo ?? (event.org === undefined ? undefined : `${event.org}/*`);
	return patterns.some((pattern) =>
		target === undefined ? pattern === "*" : repoMatches(pattern, target),
	);
}

/** Each list that isn't empty must match. Values within one list are alternatives. */
export interface EventFilter {
	repos: string[];
	prs: number[];
	kinds: string[];
	actions: string[];
}

export function matchesFilter(filter: EventFilter, event: EventSummary): boolean {
	const repoOk = filter.repos.length === 0 || inScope(filter.repos, event);
	const prOk = filter.prs.length === 0 || filter.prs.some((pr) => event.prs.includes(pr));
	const kindOk = filter.kinds.length === 0 || filter.kinds.includes(event.kind);
	const actionOk =
		filter.actions.length === 0 ||
		(event.action !== undefined && filter.actions.includes(event.action));
	return repoOk && prOk && kindOk && actionOk;
}
