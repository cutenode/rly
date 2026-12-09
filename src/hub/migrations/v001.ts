import { defineMigration } from "../migrate.ts";

// IF NOT EXISTS because hubs from before versioning already have these tables at version 0.
export default defineMigration(1, (sql) => {
	// A new id for each new hub, so clients can tell a reset hub from the one they knew.
	// migrate() creates meta, since it keeps the schema version there.
	sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('hub_id', ?)", crypto.randomUUID());
	// AUTOINCREMENT keeps seq increasing even after retention empties the table.
	sql.exec(`CREATE TABLE IF NOT EXISTS events (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		delivery TEXT NOT NULL UNIQUE,
		kind TEXT NOT NULL,
		received_at INTEGER NOT NULL,
		fields TEXT NOT NULL,
		payload BLOB
	)`);
	sql.exec("CREATE INDEX IF NOT EXISTS events_received_at ON events (received_at)");
	// head_repo is where the branch lives, so a fork's bnb/foo never claims ours.
	sql.exec(`CREATE TABLE IF NOT EXISTS branch_prs (
		repo TEXT NOT NULL,
		head_repo TEXT NOT NULL,
		branch TEXT NOT NULL,
		pr INTEGER NOT NULL,
		seen_at INTEGER NOT NULL,
		PRIMARY KEY (repo, head_repo, branch, pr)
	)`);
	// Workflow jobs don't say where their branch lives. Their run does.
	sql.exec(`CREATE TABLE IF NOT EXISTS run_heads (
		repo TEXT NOT NULL,
		run_id INTEGER NOT NULL,
		head_repo TEXT NOT NULL,
		seen_at INTEGER NOT NULL,
		PRIMARY KEY (repo, run_id)
	)`);
	sql.exec(`CREATE TABLE IF NOT EXISTS tokens (
		hash TEXT PRIMARY KEY,
		name TEXT NOT NULL UNIQUE,
		repos TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		last_seen_at INTEGER
	)`);
});
