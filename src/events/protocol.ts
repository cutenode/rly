import * as v from "valibot";
import type { EventSummary } from "./summary.ts";

/** Routes the hub serves. Clients and the hub both build URLs from these. */
export const paths = {
	/** Unauthenticated: the hub's version and which secrets are set, never their values. */
	health: "/health",
	/** GitHub posts deliveries here. */
	webhook: "/webhook",
	/** WebSocket stream of summaries; `GET /events/<seq>` returns one full payload. */
	events: "/events",
	/** Owner-only token management, authorized by ADMIN_TOKEN. */
	tokens: "/admin/tokens",
	/** Owner-only: `/admin/secrets/<user>/<name>` stores or deletes one user's secret. */
	grants: "/admin/secrets",
	/** A client's own secrets, by its token: `GET /secrets/<name>` returns one's ciphertext. */
	secrets: "/secrets",
} as const;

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

/** A token name in a URL: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
export const tokenNamePattern = /^[a-z\d][\w.-]{0,63}$/i;

/** A secret's name, with the same rules as a token's. */
export const secretNamePattern = tokenNamePattern;

/** `owner/name`, `owner/*` or `*`. */
export const repoPatternPattern = /^(\*|[\w.-]+\/(\*|[\w.-]+))$/;

/** What the admin API returns when it creates or rotates a token. The token is shown only then. */
export interface IssuedToken extends TokenScope {
	token: string;
}

/**
 * One secret the owner granted a user. The hub holds only `age` ciphertext for the user's
 * GitHub SSH keys, and hands it to the client token named like the user.
 */
export interface SecretInfo {
	user: string;
	name: string;
	/** The GitHub key ids it was encrypted to, as of the latest grant. */
	keys: number[];
	grantedAt: string;
	fetchedAt?: string;
}

/** What the owner sends to grant a secret. */
export interface SecretGrant {
	ciphertext: string;
	keys: number[];
}

/** What the hub answers a grant with: whether the user's keys differ from the last grant's. */
export interface GrantResult extends SecretInfo {
	replaced: boolean;
	keysChanged: boolean;
}

/** How often one token may fetch secrets, and over what window. */
export const secretFetchLimit = { count: 30, windowMs: 60 * 60 * 1000 } as const;

/** The secrets setup gives the hub. */
export const secretNames = ["WEBHOOK_SECRET", "ADMIN_TOKEN"] as const;

export type SecretName = (typeof secretNames)[number];

/** What `GET /health` returns: each secret's fingerprint, or null when it isn't set. */
export const healthSchema = v.object({
	service: v.literal("rly"),
	version: v.string(),
	secrets: v.object({
		WEBHOOK_SECRET: v.nullable(v.string()),
		ADMIN_TOKEN: v.nullable(v.string()),
	}),
});

export type Health = v.InferOutput<typeof healthSchema>;

/**
 * SHA-256 of `rly-secret:` and the secret, in hex, so setup can tell which value a hub
 * holds without anyone seeing it. The prefix matters: for a secret over 64 bytes, its
 * plain SHA-256 is the key GitHub's HMAC actually signs with.
 */
export async function secretFingerprint(secret: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`rly-secret:${secret}`),
	);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Clients send this text frame to check the socket; the hub answers `pong` without waking up. */
export const ping = "ping";
export const pong = "pong";

/** Close codes the hub uses. Clients stop reconnecting on these. */
export const closeCodes = { tokenRevoked: 4001 } as const;

export const eventSummarySchema: v.GenericSchema<EventSummary> = v.object({
	seq: v.number(),
	at: v.string(),
	delivery: v.string(),
	kind: v.string(),
	action: v.optional(v.string()),
	repo: v.optional(v.string()),
	org: v.optional(v.string()),
	prs: v.array(v.number()),
	issue: v.optional(v.number()),
	sha: v.optional(v.string()),
	branch: v.optional(v.string()),
	base: v.optional(v.string()),
	author: v.optional(v.string()),
	fork: v.optional(v.boolean()),
	association: v.optional(v.string()),
	workflow: v.optional(v.string()),
	name: v.optional(v.string()),
	id: v.optional(v.number()),
	status: v.optional(v.string()),
	conclusion: v.optional(v.string()),
	runner: v.optional(v.string()),
	url: v.optional(v.string()),
	actor: v.optional(v.string()),
});

const frameSchema = v.variant("type", [
	/**
	 * First frame on every connection. `hub` names this hub instance: seqs only compare
	 * within one. `seq` is the newest event it holds (0 when empty) and `oldest` the oldest
	 * it still keeps (`seq + 1` when empty). `replay` backlog events follow before live ones.
	 * A client resuming with another instance's `hub`, or a `since` above `seq`, gets
	 * everything the hub has.
	 */
	v.object({
		type: v.literal("hello"),
		hub: v.string(),
		seq: v.number(),
		oldest: v.number(),
		replay: v.number(),
	}),
	v.object({ type: v.literal("event"), event: eventSummarySchema }),
]);

/** Every frame the hub sends, as JSON text. */
export type HubFrame = v.InferOutput<typeof frameSchema>;

export function parseFrame(text: string): HubFrame | undefined {
	try {
		const result = v.safeParse(frameSchema, JSON.parse(text));
		return result.success ? result.output : undefined;
	} catch {
		return undefined;
	}
}
