import * as v from "valibot";
import {
	healthSchema,
	paths,
	secretFingerprint,
	secretNames,
	type Health,
	type IssuedToken,
	type SecretName,
	type TokenInfo,
} from "../events/protocol.ts";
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
			fix: "Check the hub URL. The owner can redeploy it with `rly setup --yes`",
		});
	}
	const parsed = v.safeParse(healthSchema, await response.json().catch(() => undefined));
	if (!response.ok || !parsed.success) {
		throw new CliError(`no rly hub at ${hub}`, {
			why: `${paths.health} answered ${response.status}`,
			fix: "Check the hub URL. The owner can redeploy it with `rly setup --yes`",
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
			problems.push(`${name} isn't the one in config.json`);
		}
	}
	return problems;
}

/** The owner's side of the hub: token management with ADMIN_TOKEN. */
export interface Admin {
	hub: string;
	adminToken: string;
}

export async function putToken(admin: Admin, name: string, repos: string[]): Promise<IssuedToken> {
	const response = await adminFetch(admin, `/${encodeURIComponent(name)}`, {
		method: "PUT",
		body: JSON.stringify({ repos }),
	});
	return (await response.json()) as IssuedToken;
}

/** Gives a token other repos and keeps its value, so its running mirror stays connected. */
export async function setTokenRepos(admin: Admin, name: string, repos: string[]): Promise<void> {
	await adminFetch(admin, `/${encodeURIComponent(name)}`, {
		method: "PATCH",
		body: JSON.stringify({ repos }),
	});
}

export async function listTokens(admin: Admin): Promise<TokenInfo[]> {
	return (await (await adminFetch(admin, "")).json()) as TokenInfo[];
}

export async function removeToken(admin: Admin, name: string): Promise<void> {
	await adminFetch(admin, `/${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** The hub's own error, with its why and fix, or a CliError saying it couldn't be reached. */
async function adminFetch(admin: Admin, path: string, init: RequestInit = {}): Promise<Response> {
	let response: Response;
	try {
		response = await fetch(admin.hub + paths.tokens + path, {
			...init,
			headers: { Authorization: `Bearer ${admin.adminToken}`, "Content-Type": "application/json" },
			signal: AbortSignal.timeout(30_000),
		});
	} catch (error) {
		throw new CliError(`couldn't reach ${admin.hub}`, {
			// fetch only rejects with a TypeError or an AbortError.
			why: (error as Error).message,
			fix: "Run `rly doctor` to see what's wrong",
		});
	}
	if (response.ok) return response;
	const body = (await response.json().catch(() => ({}))) as {
		error?: string;
		why?: string;
		fix?: string;
	};
	throw new CliError(body.error ?? `the hub answered ${response.status}`, {
		...(body.why && { why: body.why }),
		fix:
			response.status === 401
				? "This config's admin token doesn't match the hub's. Run `rly setup --yes` to set it again"
				: (body.fix ?? "Run `rly doctor` to see what's wrong"),
	});
}
