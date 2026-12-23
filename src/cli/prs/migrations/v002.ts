import { defineStoreMigration } from "../db.ts";

// Apart from prs, which events rewrite, so only `rly link` ever changes a link.
export default defineStoreMigration(
	2,
	`CREATE TABLE links (
		repo TEXT NOT NULL,
		number INTEGER NOT NULL,
		owner TEXT,
		note TEXT,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (repo, number)
	);`,
);
