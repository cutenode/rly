import { defineStoreMigration } from "../db.ts";

// One row per pull request and event, claimed before the command starts, so it never runs
// twice. Kept after the pull request is pruned: one reopened later mustn't run it again.
export default defineStoreMigration(
	3,
	`CREATE TABLE reactions (
		repo TEXT NOT NULL,
		number INTEGER NOT NULL,
		event TEXT NOT NULL,
		command TEXT NOT NULL,
		code INTEGER,
		started_at TEXT NOT NULL,
		finished_at TEXT,
		PRIMARY KEY (repo, number, event)
	);`,
);
