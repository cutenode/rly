import type { DatabaseSync } from "node:sqlite";
import type { PrLink } from "./types.ts";

/** What `rly link` changes. A field left out stays as it was, and an empty one clears it. */
export interface LinkChange {
	owner?: string;
	note?: string;
}

export function setLink(
	db: DatabaseSync,
	repo: string,
	number: number,
	change: LinkChange,
	at: string,
): void {
	const current = getLink(db, repo, number);
	const owner = change.owner === undefined ? (current?.owner ?? null) : change.owner || null;
	const note = change.note === undefined ? (current?.note ?? null) : change.note || null;
	if (owner === null && note === null) {
		db.prepare("DELETE FROM links WHERE repo = ? AND number = ?").run(repo, number);
		return;
	}
	db.prepare(
		`INSERT INTO links (repo, number, owner, note, updated_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (repo, number) DO UPDATE SET owner = excluded.owner, note = excluded.note,
			updated_at = excluded.updated_at`,
	).run(repo, number, owner, note, at);
}

export function getLink(db: DatabaseSync, repo: string, number: number): PrLink | null {
	const row = db
		.prepare("SELECT owner, note FROM links WHERE repo = ? AND number = ?")
		.get(repo, number) as PrLink | undefined;
	return row ?? null;
}
