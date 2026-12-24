import { defineMigration } from "../migrate.ts";

// Secrets the owner granted, as age ciphertext only, and each token's recent fetches for
// the rate limit. IF NOT EXISTS because a hub adopted at version 0 runs every step.
export default defineMigration(3, (sql) => {
	sql.exec(`CREATE TABLE IF NOT EXISTS secrets (
		user TEXT NOT NULL,
		name TEXT NOT NULL,
		ciphertext TEXT NOT NULL,
		keys TEXT NOT NULL,
		granted_at INTEGER NOT NULL,
		fetched_at INTEGER,
		PRIMARY KEY (user, name)
	)`);
	sql.exec("CREATE TABLE IF NOT EXISTS secret_fetches (token TEXT NOT NULL, at INTEGER NOT NULL)");
	sql.exec("CREATE INDEX IF NOT EXISTS secret_fetches_token_at ON secret_fetches (token, at)");
});
