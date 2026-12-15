import { isResumed, type Line } from "./lines.ts";

/** One readable line per event, for people. Agents should pass --json. */
export function formatLine(line: Line): string {
	if (isResumed(line)) {
		const lost = line.reset
			? ", hub was reset"
			: line.missed
				? `, missed #${line.missed.from}-#${line.missed.to}`
				: "";
		return `resumed from #${line.from}, replayed ${line.replayed} ${line.replayed === 1 ? "event" : "events"}${lost}`;
	}
	const parts = [
		`#${line.seq}`,
		line.repo ?? line.org ?? "-",
		line.action ? `${line.kind}.${line.action}` : line.kind,
		line.prs.length > 0 ? `pr ${line.prs.join(",")}` : undefined,
		line.issue === undefined ? undefined : `issue ${line.issue}`,
		line.branch,
		line.name === undefined ? undefined : JSON.stringify(line.name),
		line.conclusion ?? line.status,
		line.url,
	];
	return parts.filter((part) => part !== undefined && part !== "").join(" ");
}
