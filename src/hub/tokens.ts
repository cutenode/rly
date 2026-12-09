/** What a client token may see. Stored per token and on each of its sockets. */
export interface TokenScope {
	name: string;
	/** Repo patterns: `owner/name`, `owner/*` or `*`. */
	repos: string[];
}

export interface TokenInfo extends TokenScope {
	createdAt: string;
	lastSeenAt?: string;
}

export const tokenPrefix = "rly_";

/** A token name in a URL: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
export const tokenNamePattern = /^[a-z\d][\w.-]{0,63}$/i;

/** `owner/name`, `owner/*` or `*`. */
export const repoPatternPattern = /^(\*|[\w.-]+\/(\*|[\w.-]+))$/;

export function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return tokenPrefix + toHex(bytes);
}

/** Tokens carry 256 random bits, so a plain SHA-256 is enough to store them by. */
export async function hashToken(token: string): Promise<string> {
	return toHex(new Uint8Array(await sha256(token)));
}

/** Compares two secrets in constant time, whatever their lengths. */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
	const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
	return crypto.subtle.timingSafeEqual(a, b);
}

export function bearer(request: Request): string | undefined {
	const header = request.headers.get("Authorization");
	return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
}

async function sha256(text: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type TokenRow = {
	hash: string;
	name: string;
	repos: string;
	created_at: number;
	last_seen_at: number | null;
};

function toScope(row: Pick<TokenRow, "name" | "repos">): TokenScope {
	return { name: row.name, repos: JSON.parse(row.repos) as string[] };
}

export function findToken(sql: SqlStorage, hash: string): TokenScope | undefined {
	const row = sql.exec<TokenRow>("SELECT * FROM tokens WHERE hash = ?", hash).toArray()[0];
	return row && toScope(row);
}

/** Creates the token, or replaces it so the old one stops working. */
export function saveToken(sql: SqlStorage, scope: TokenScope, hash: string, now: number): void {
	sql.exec("DELETE FROM tokens WHERE name = ?", scope.name);
	sql.exec(
		"INSERT INTO tokens (hash, name, repos, created_at) VALUES (?, ?, ?, ?)",
		hash,
		scope.name,
		JSON.stringify(scope.repos),
		now,
	);
}

export function deleteToken(sql: SqlStorage, name: string): boolean {
	return sql.exec("DELETE FROM tokens WHERE name = ?", name).rowsWritten > 0;
}

export function touchToken(sql: SqlStorage, name: string, now: number): void {
	sql.exec("UPDATE tokens SET last_seen_at = ? WHERE name = ?", now, name);
}

export function listTokens(sql: SqlStorage): TokenInfo[] {
	return sql
		.exec<TokenRow>("SELECT * FROM tokens ORDER BY name")
		.toArray()
		.map((row) => ({
			...toScope(row),
			createdAt: new Date(row.created_at).toISOString(),
			...(row.last_seen_at === null
				? {}
				: { lastSeenAt: new Date(row.last_seen_at).toISOString() }),
		}));
}
