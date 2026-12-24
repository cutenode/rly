import {
	secretFetchLimit,
	type GrantResult,
	type SecretGrant,
	type SecretInfo,
} from "../events/protocol.ts";

type SecretRow = {
	user: string;
	name: string;
	ciphertext: string;
	keys: string;
	granted_at: number;
	fetched_at: number | null;
};

function toInfo(row: SecretRow): SecretInfo {
	return {
		user: row.user,
		name: row.name,
		keys: JSON.parse(row.keys) as number[],
		grantedAt: new Date(row.granted_at).toISOString(),
		...(row.fetched_at !== null && { fetchedAt: new Date(row.fetched_at).toISOString() }),
	};
}

function findSecret(sql: SqlStorage, user: string, name: string): SecretRow | undefined {
	return sql
		.exec<SecretRow>("SELECT * FROM secrets WHERE user = ? AND name = ?", user, name)
		.toArray()[0];
}

/** Stores a grant, replacing the user's earlier value of that name. */
export function saveSecret(
	sql: SqlStorage,
	user: string,
	name: string,
	grant: SecretGrant,
	now: number,
): GrantResult {
	const earlier = findSecret(sql, user, name);
	const keys = JSON.stringify(grant.keys.toSorted((a, b) => a - b));
	sql.exec(
		`INSERT INTO secrets (user, name, ciphertext, keys, granted_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (user, name) DO UPDATE SET
			ciphertext = excluded.ciphertext, keys = excluded.keys,
			granted_at = excluded.granted_at, fetched_at = NULL`,
		user,
		name,
		grant.ciphertext,
		keys,
		now,
	);
	return {
		...toInfo(findSecret(sql, user, name) as SecretRow),
		replaced: earlier !== undefined,
		keysChanged: earlier !== undefined && earlier.keys !== keys,
	};
}

export function deleteSecret(sql: SqlStorage, user: string, name: string): boolean {
	return sql.exec("DELETE FROM secrets WHERE user = ? AND name = ?", user, name).rowsWritten > 0;
}

/** Every grant, or one user's. */
export function listSecrets(sql: SqlStorage, user?: string): SecretInfo[] {
	const rows =
		user === undefined
			? sql.exec<SecretRow>("SELECT * FROM secrets ORDER BY user, name")
			: sql.exec<SecretRow>("SELECT * FROM secrets WHERE user = ? ORDER BY name", user);
	return rows.toArray().map(toInfo);
}

/**
 * Counts a fetch against the token's limit. Returns how many seconds until it may fetch
 * again when it's over, else undefined. Refused fetches count too, so guessing names
 * spends the same budget.
 */
export function chargeFetch(sql: SqlStorage, token: string, now: number): number | undefined {
	sql.exec("DELETE FROM secret_fetches WHERE at <= ?", now - secretFetchLimit.windowMs);
	const recent = sql
		.exec<{ at: number }>(
			"SELECT at FROM secret_fetches WHERE token = ? ORDER BY at LIMIT ?",
			token,
			secretFetchLimit.count,
		)
		.toArray();
	if (recent.length < secretFetchLimit.count) {
		sql.exec("INSERT INTO secret_fetches (token, at) VALUES (?, ?)", token, now);
		return undefined;
	}
	const [oldest] = recent as [{ at: number }];
	return Math.ceil((oldest.at + secretFetchLimit.windowMs - now) / 1000);
}

/** The ciphertext of one of the user's secrets, marking it fetched. */
export function fetchSecret(
	sql: SqlStorage,
	user: string,
	name: string,
	now: number,
): string | undefined {
	const row = findSecret(sql, user, name);
	if (row === undefined) return undefined;
	sql.exec("UPDATE secrets SET fetched_at = ? WHERE user = ? AND name = ?", now, user, name);
	return row.ciphertext;
}
