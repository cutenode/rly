import * as v from "valibot";
import {
	healthSchema,
	paths,
	secretFingerprint,
	secretNames,
	type GrantResult,
	type Health,
	type IssuedToken,
	type SecretGrant,
	type SecretInfo,
	type SecretName,
	type TokenInfo,
} from "../events/protocol.ts";
import { TokenRefused } from "./client.ts";
import { checkHubFix, type Connection } from "./config.ts";
import { CliError } from "./errors.ts";

/** The hub's health route. Throws when nothing answers or what answers isn't a hub. */
export async function fetchHealth(hub: string, signal?: AbortSignal): Promise<Health> {
	let response: Response;
	try {
		response = await fetch(hub + paths.health, { signal: signal ?? null });
	} catch (error) {
		throw new CliError(`couldn't reach ${hub}`, {
			// fetch only rejects with a TypeError or an AbortError.
			why: (error as Error).message,
			fix: checkHubFix,
		});
	}
	const parsed = v.safeParse(healthSchema, await response.json().catch(() => undefined));
	if (!response.ok || !parsed.success) {
		throw new CliError(`no rly hub at ${hub}`, {
			why: `${paths.health} answered ${response.status}`,
			fix: checkHubFix,
		});
	}
	return parsed.output;
}

/**
 * What's wrong with the hub's secrets, one line each: unset, or, when `expected` is given,
 * holding another value. Empty when they're all right.
 */
export async function secretProblems(
	health: Health,
	expected?: Record<SecretName, string>,
): Promise<string[]> {
	const problems: string[] = [];
	for (const name of secretNames) {
		const held = health.secrets[name];
		if (held === null) problems.push(`${name} isn't set`);
		else if (expected && held !== (await secretFingerprint(expected[name]))) {
			problems.push(`${name} differs from config.json`);
		}
	}
	return problems;
}

/** The owner's side of the hub: tokens and grants, with ADMIN_TOKEN. */
export interface Admin {
	hub: string;
	adminToken: string;
}

export async function putToken(admin: Admin, name: string, repos: string[]): Promise<IssuedToken> {
	const response = await adminFetch(admin, tokenPath(name), {
		method: "PUT",
		body: JSON.stringify({ repos }),
	});
	return (await response.json()) as IssuedToken;
}

/** Gives a token other repos and keeps its value, so its running mirror stays connected. */
export async function setTokenRepos(admin: Admin, name: string, repos: string[]): Promise<void> {
	await adminFetch(admin, tokenPath(name), {
		method: "PATCH",
		body: JSON.stringify({ repos }),
	});
}

export async function listTokens(admin: Admin): Promise<TokenInfo[]> {
	return (await (await adminFetch(admin, paths.tokens)).json()) as TokenInfo[];
}

export async function removeToken(admin: Admin, name: string): Promise<void> {
	await adminFetch(admin, tokenPath(name), { method: "DELETE" });
}

const tokenPath = (name: string) => `${paths.tokens}/${encodeURIComponent(name)}`;
const grantPath = (user: string, name: string) =>
	`${paths.grants}/${encodeURIComponent(user)}/${encodeURIComponent(name)}`;

export async function putGrant(
	admin: Admin,
	user: string,
	name: string,
	grant: SecretGrant,
): Promise<GrantResult> {
	const response = await adminFetch(admin, grantPath(user, name), {
		method: "PUT",
		body: JSON.stringify(grant),
	});
	return (await response.json()) as GrantResult;
}

export async function removeGrant(admin: Admin, user: string, name: string): Promise<void> {
	await adminFetch(admin, grantPath(user, name), { method: "DELETE" });
}

export async function listGrants(admin: Admin): Promise<SecretInfo[]> {
	return (await (await adminFetch(admin, paths.grants)).json()) as SecretInfo[];
}

/** The secrets granted to the user this client's token is named for. */
export async function listOwnSecrets(connection: Connection): Promise<SecretInfo[]> {
	return (await (await clientFetch(connection, paths.secrets)).json()) as SecretInfo[];
}

/** One of this client's secrets, still encrypted. */
export async function fetchOwnSecret(connection: Connection, name: string): Promise<string> {
	const response = await clientFetch(connection, `${paths.secrets}/${encodeURIComponent(name)}`);
	return ((await response.json()) as { ciphertext: string }).ciphertext;
}

function adminFetch(admin: Admin, path: string, init: RequestInit = {}): Promise<Response> {
	return hubFetch(admin.hub, path, admin.adminToken, init, () => {
		throw new CliError("wrong or missing admin token", {
			why: "The admin token in config.json doesn't match the hub's",
			fix: "Run `rly setup --yes`",
		});
	});
}

function clientFetch(connection: Connection, path: string): Promise<Response> {
	return hubFetch(connection.hub, path, connection.token, {}, () => {
		throw new TokenRefused(connection.hub);
	});
}

/**
 * The hub's answer, or its own error with its why and fix. `refused` throws for a 401.
 * Throws a CliError saying so when the hub can't be reached.
 */
async function hubFetch(
	hub: string,
	path: string,
	token: string,
	init: RequestInit,
	refused: () => never,
): Promise<Response> {
	let response: Response;
	try {
		response = await fetch(hub + path, {
			...init,
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			signal: AbortSignal.timeout(30_000),
		});
	} catch (error) {
		throw new CliError(`couldn't reach ${hub}`, {
			// fetch only rejects with a TypeError or an AbortError.
			why: (error as Error).message,
			fix: "Run `rly doctor`",
		});
	}
	if (response.ok) return response;
	const body = (await response.json().catch(() => ({}))) as {
		error?: string;
		why?: string;
		fix?: string;
	};
	if (response.status === 401) refused();
	const message = body.error ?? `the hub answered ${response.status}`;
	throw new CliError(message, {
		...(body.why && { why: body.why }),
		fix: body.fix ?? "Run `rly doctor`",
	});
}
