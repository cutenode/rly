import { defineStoreMigration } from "../db.ts";

// Times are ISO strings from the hub, which sort the same as the instants they name.
export default defineStoreMigration(
	1,
	`CREATE TABLE prs (
		repo TEXT NOT NULL,
		number INTEGER NOT NULL,
		title TEXT,
		author TEXT,
		branch TEXT,
		base TEXT,
		head TEXT,
		fork INTEGER NOT NULL DEFAULT 0,
		state TEXT NOT NULL,
		merged_at TEXT,
		url TEXT,
		queue_status TEXT,
		queue_sha TEXT,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (repo, number)
	);
	CREATE INDEX prs_state ON prs (state, updated_at);
	CREATE TABLE reviews (
		repo TEXT NOT NULL,
		id INTEGER NOT NULL,
		number INTEGER NOT NULL,
		reviewer TEXT,
		association TEXT,
		state TEXT NOT NULL,
		at TEXT NOT NULL,
		PRIMARY KEY (repo, id)
	);
	CREATE INDEX reviews_pr ON reviews (repo, number);
	CREATE TABLE checks (
		repo TEXT NOT NULL,
		sha TEXT NOT NULL,
		kind TEXT NOT NULL,
		key TEXT NOT NULL,
		name TEXT NOT NULL,
		workflow TEXT,
		id INTEGER,
		status TEXT,
		conclusion TEXT,
		url TEXT,
		at TEXT NOT NULL,
		PRIMARY KEY (repo, sha, kind, key)
	);
	CREATE INDEX checks_at ON checks (at);
	CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
);
