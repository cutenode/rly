import { defineMigration } from "../migrate.ts";

// The alarm drops links older than retention. Without these, each of those deletes scans its table.
// IF NOT EXISTS because a hub adopted at version 0 runs every step, this one included.
export default defineMigration(2, (sql) => {
	sql.exec("CREATE INDEX IF NOT EXISTS branch_prs_seen_at ON branch_prs (seen_at)");
	sql.exec("CREATE INDEX IF NOT EXISTS run_heads_seen_at ON run_heads (seen_at)");
});
