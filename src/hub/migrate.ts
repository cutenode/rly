/** One step of the hub's SQLite schema. Steps run in order, once each, in their own transaction. */
export interface Migration {
	version: number;
	up(sql: SqlStorage): void;
}

/**
 * Declares a schema step. Each lives in its own file in migrations/, named for its version
 * (`v002.ts`), so adding one is adding a file. Never edit a step a deployed hub has run:
 * add the next one instead.
 */
export function defineMigration(version: number, up: (sql: SqlStorage) => void): Migration {
	return { version, up };
}

// Durable Object SQLite refuses PRAGMA user_version (SQLITE_AUTH), so the version is a meta row.
const schemaKey = "schema_version";

/** The schema version a hub's storage is at, 0 before its first migration. */
export function schemaVersion(sql: SqlStorage): number {
	sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	const row = sql
		.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", schemaKey)
		.toArray()[0];
	return row === undefined ? 0 : Number(row.value);
}

export interface Migrated {
	from: number;
	to: number;
}

/**
 * Brings storage up to the newest schema. Each step and its version bump commit together,
 * so a step that throws leaves the hub at the last version that finished.
 */
export function migrate(
	storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
	steps: readonly Migration[],
): Migrated {
	for (const [index, step] of steps.entries()) {
		if (step.version !== index + 1) {
			throw new Error(`migration ${index + 1} declares version ${step.version}`);
		}
	}
	const from = schemaVersion(storage.sql);
	if (from > steps.length) {
		throw new Error(
			`storage is at schema ${from}, newer than this hub's ${steps.length}. Deploy the newer hub`,
		);
	}
	for (const step of steps.slice(from)) {
		storage.transactionSync(() => {
			step.up(storage.sql);
			storage.sql.exec(
				"INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
				schemaKey,
				String(step.version),
			);
		});
	}
	return { from, to: steps.length };
}
