import { plain } from "../format.ts";
import type { PrView } from "./types.ts";

/** One line per pull request: where it is, its state, CI on its head, reviews, then its title. */
export function formatPr(pr: PrView): string {
	return plain(
		[
			`${pr.repo}#${pr.number}`,
			pr.state,
			pr.ci?.state && `ci ${pr.ci.state}`,
			pr.reviewDecision,
			pr.queue && `queue ${pr.queue.status}`,
			pr.branch,
			pr.title && JSON.stringify(pr.title),
		]
			.filter(Boolean)
			.join(" "),
	);
}
