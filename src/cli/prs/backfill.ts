import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import type { EventSummary } from "../../events/summary.ts";
import { isResumed, parseLine } from "../lines.ts";
import { fold, foldedKinds } from "./fold.ts";
import { transaction } from "./db.ts";

const backfilledKey = "backfilled";

// Most lines are jobs and check runs, so lines are matched as text before they're parsed.
const foldedLine = new RegExp(`"kind":"(${[...foldedKinds].join("|")})"`);

/**
 * Folds the events the mirror already wrote, once per store: the rotated all.jsonl.1, then
 * all.jsonl. Returns how many events it folded, or undefined when the store already had them.
 */
export async function backfill(db: DatabaseSync, eventsDir: string): Promise<number | undefined> {
	const done = db.prepare("SELECT value FROM meta WHERE key = ?").get(backfilledKey);
	if (done) return undefined;
	const events: EventSummary[] = [];
	for (const file of ["all.jsonl.1", "all.jsonl"]) {
		const stream = createReadStream(join(eventsDir, file), "utf8");
		const missing = new Promise<boolean>((resolve) => {
			stream.once("error", () => resolve(true));
			stream.once("open", () => resolve(false));
		});
		if (await missing) continue;
		for await (const text of createInterface({ input: stream, crlfDelay: Infinity })) {
			if (!foldedLine.test(text)) continue;
			const line = parseLine(text);
			if (line && !isResumed(line)) events.push(line);
		}
	}
	transaction(db, () => {
		for (const event of events) {
			fold(db, event);
		}
		db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
			backfilledKey,
			new Date().toISOString(),
		);
	});
	return events.length;
}
