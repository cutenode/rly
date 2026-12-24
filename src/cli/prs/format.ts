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
			pr.link?.owner && `owner ${pr.link.owner}`,
			pr.branch,
			pr.title && JSON.stringify(pr.title),
		]
			.filter(Boolean)
			.join(" "),
	);
}

/** formatPr, then its worktree, note and each check on its head, one per line. */
export function formatPrDetail(pr: PrView): string {
	const lines = [
		formatPr(pr),
		pr.worktree && `  worktree ${pr.worktree}`,
		pr.link?.note && `  note ${pr.link.note}`,
		...(pr.ci?.checks ?? []).map((check) =>
			`  ${check.name} ${check.conclusion ?? check.status ?? ""} ${check.url ?? ""}`.trimEnd(),
		),
	];
	return lines
		.filter((line): line is string => Boolean(line))
		.map((line) => `${plain(line)}\n`)
		.join("");
}
