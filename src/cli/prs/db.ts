import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Dirs } from "../config.ts";
import { makePrivateDir, privateFileMode } from "../private.ts";
import { chmodSync } from "node:fs";
import { migrations } from "./migrations/index.ts";

/** One step of the PR store's schema. Steps run in order, once each. */
export interface StoreMigration {
	version: number;
	sql: string;
}

/**
 * Declares a schema step. Each lives in its own file in migrations/, named for its version
 * (`v002.ts`), so adding one is adding a file. Never edit a step a store may have run.
 */
export function defineStoreMigration(version: number, sql: string): StoreMigration {
	return { version, sql };
}

/** `<state>/prs.db`, next to the events folder. */
export function storeFile(dirs: Dirs): string {
	return join(dirs.state, "prs.db");
}

/**
 * Opens the PR store, creating it and bringing its schema up to date. The mirror writes
 * events into it, and `sync` and `link` write their own rows, so writers wait on each
 * other's locks instead of failing.
 */
export async function openStore(dirs: Dirs): Promise<DatabaseSync> {
	await makePrivateDir(dirs.state);
	const file = storeFile(dirs);
	const db = new DatabaseSync(file, { timeout: 5000 });
	// It names private repos' pull requests, like the events folder.
	chmodSync(file, privateFileMode);
	db.exec("PRAGMA journal_mode = WAL");
	migrate(db, migrations);
	return db;
}

export function migrate(db: DatabaseSync, steps: readonly StoreMigration[]): void {
	for (const [index, step] of steps.entries()) {
		if (step.version !== index + 1) {
			throw new Error(`migration ${index + 1} declares version ${step.version}`);
		}
	}
	const version = () =>
		(db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
	if (version() >= steps.length) return;
	// The steps left and their version bump commit together. The version is read again under
	// the lock, since another process may have migrated while this one waited for it.
	transaction(db, () => {
		for (const step of steps.slice(version())) db.exec(step.sql);
		db.exec(`PRAGMA user_version = ${steps.length}`);
	});
}

/** Runs `body` in one write transaction, taken up front so a busy store waits instead of failing. */
export function transaction<T>(db: DatabaseSync, body: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = body();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}
