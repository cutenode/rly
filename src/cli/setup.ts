import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createLogger } from "evlog";
import { paths, type Health, type SecretName } from "../events/protocol.ts";
import { checkConnection, subscribe, TokenRefused } from "./client.ts";
import type { Context } from "./command.ts";
import { readConfig, writeConfig, type Config, type Connection } from "./config.ts";
import { CliError, exitCodes } from "./errors.ts";
import { ensureHook, hookTarget, pingHook, type HookResult, type HookTarget } from "./github.ts";
import {
	fetchHealth,
	listTokens,
	putToken,
	secretProblems,
	setTokenRepos,
	type Admin,
} from "./hub-api.ts";
import { chooseAccount, deployHub, notSignedIn, whoami, wranglerVersion } from "./wrangler.ts";

export interface SetupOptions {
	repos: string[];
	yes: boolean;
	name?: string;
	accountId?: string;
	/** How long to wait for new secrets to reach the hub, and then for the pings. */
	timeoutMs: number;
}

export type HookOutcome =
	| (HookResult & { ping: "received" | "missed" })
	| { repo: string; status: "failed"; error: string; fix?: string };

export interface SetupResult {
	/** The hub setup deployed, which this machine owns. */
	hub: string;
	/** The hub this machine's tail, wait and mirror read. Another one after `setup --connect`. */
	reads: string | undefined;
	worker: string;
	accountId: string;
	version: string;
	token: { name: string; issued: boolean };
	hooks: HookOutcome[];
	config: string;
}

const workerNamePattern = /^[a-z\d][a-z\d-]{0,62}$/;

/**
 * Deploys the hub, sets its secrets, issues this machine's token and puts a webhook on
 * each repo or org. Every step checks what's already there first, so running it again
 * fixes whatever drifted and changes nothing else.
 */
export async function setupOwner(context: Context, options: SetupOptions): Promise<SetupResult> {
	const { io, dirs } = context;
	const config = await readConfig(dirs);
	const owner = config.owner;
	const repos = await chooseRepos(context, [...(owner?.repos ?? []), ...options.repos]);
	const targets = repos.map(hookTarget);
	const name = options.name ?? owner?.workerName ?? "rly";
	if (!workerNamePattern.test(name)) {
		throw new CliError(`"${name}" can't be a Worker name`, {
			fix: "Use lowercase letters, digits and dashes, up to 63 characters",
			exitCode: exitCodes.usage,
		});
	}

	const who = await whoami(io);
	if (!who) throw notSignedIn(options.accountId);
	const accountId = chooseAccount(who, options.accountId ?? owner?.accountId);
	const moved = name !== owner?.workerName || accountId !== owner.accountId;
	if (owner?.hub !== undefined && moved) {
		// A second Worker would leave the first one running, with its hooks and tokens out of reach.
		throw new CliError(`this machine already owns the hub "${owner.workerName}" at ${owner.hub}`, {
			why: "Another --name or --account-id would deploy a second hub and leave the first running",
			fix: `Drop --name and --account-id to keep that hub. To move, delete the old Worker with \`npx --yes wrangler@${wranglerVersion} delete --name ${owner.workerName}\`, remove "owner" from config.json, then run \`rly setup\` again`,
			exitCode: exitCodes.usage,
		});
	}
	await confirm(
		context,
		options.yes,
		`Deploy the hub as "${name}" and add webhooks to ${repos.join(", ")}?`,
	);

	// Saved before anything is deployed, so a run that fails halfway reuses them next time.
	const secrets = {
		webhookSecret: owner?.webhookSecret ?? randomBytes(32).toString("hex"),
		adminToken: owner?.adminToken ?? randomBytes(32).toString("hex"),
	};
	const tokenName = owner?.tokenName ?? machineTokenName();
	// Repos join owner.repos only once their hook works, so a typo isn't kept forever.
	const known = owner?.repos ?? [];
	const ownerBlock = { ...owner, workerName: name, accountId, ...secrets, repos: known, tokenName };
	let saved: Config = { ...config, owner: ownerBlock };
	await writeConfig(dirs, saved);

	context.status({ message: `deploying the hub as ${name}`, step: "deploy" });
	const hubSecrets = { WEBHOOK_SECRET: secrets.webhookSecret, ADMIN_TOKEN: secrets.adminToken };
	const hub = await deployHub(io, { name, accountId }, hubSecrets);
	const health = await waitForSecrets(context, hub, hubSecrets, options.timeoutMs);
	context.status({ message: `rly ${health.version} is up at ${hub}`, step: "health", hub });

	const admin: Admin = { hub, adminToken: secrets.adminToken };
	const token = await machineToken(context, admin, saved, tokenName, repos, options.timeoutMs);
	// The machine reads its own hub unless it joined another with --connect.
	const readsOwnHub = config.hub === undefined || config.hub === owner?.hub || config.hub === hub;
	saved = {
		...saved,
		...(readsOwnHub && { hub, token: token.value }),
		owner: { ...ownerBlock, hub, token: token.value },
	};
	const configPath = await writeConfig(dirs, saved);

	const webhook = hub + paths.webhook;
	const hooks: HookOutcome[] = [];
	const made: { target: HookTarget; result: HookResult }[] = [];
	for (const target of targets) {
		try {
			const result = await ensureHook(io, target, { url: webhook, secret: secrets.webhookSecret });
			made.push({ target, result });
			context.status({
				message: `${target.spec}: webhook ${result.id} ${result.status}`,
				hook: result,
			});
		} catch (caught) {
			// Usually a CliError with a fix. Anything else still fails just this repo.
			const error = caught as Partial<CliError> & Error;
			hooks.push({
				repo: target.spec,
				status: "failed",
				error: error.message,
				...(error.fix && { fix: error.fix }),
			});
			context.status({
				message: `${target.spec}: ${error.message}`,
				error: error.message,
				fix: error.fix,
			});
		}
	}
	const kept = repos.filter(
		(repo) => known.includes(repo) || made.some(({ target }) => target.spec === repo),
	);
	saved = { ...saved, owner: { ...ownerBlock, hub, token: token.value, repos: kept } };
	await writeConfig(dirs, saved);
	const received = await pingAll(context, { hub, token: token.value }, made, options.timeoutMs);
	for (const { result } of made) {
		const ping = received.has(result.id) ? "received" : "missed";
		hooks.push({ ...result, ping });
		context.status({ message: `${result.repo}: ping ${ping}`, repo: result.repo, ping });
	}
	log({ setup: { hub, worker: name, repos, hooks } });
	return {
		hub,
		reads: saved.hub,
		worker: name,
		accountId,
		version: health.version,
		token: { name: tokenName, issued: token.issued },
		hooks: hooks.toSorted((a, b) => repos.indexOf(a.repo) - repos.indexOf(b.repo)),
		config: configPath,
	};
}

/** Joins someone else's hub: checks the token gets a hello, then saves hub and token. */
export async function connect(
	context: Context,
	connection: Connection,
	timeoutMs: number,
): Promise<{ hub: string; hubId: string; seq: number; ownHub?: string; config: string }> {
	const ready = await checkConnection(connection, context.io.signal, timeoutMs);
	const config = await readConfig(context.dirs);
	const path = await writeConfig(context.dirs, { ...config, ...connection });
	// The owner block, and the hub it points at, stay as they were. Only the hub read changes.
	const ownHub = config.owner?.hub;
	return {
		hub: connection.hub,
		hubId: ready.hubId,
		seq: ready.seq,
		...(ownHub && { ownHub }),
		config: path,
	};
}

async function chooseRepos(context: Context, given: string[]): Promise<string[]> {
	if (given.length === 0 && context.io.prompt) {
		const answer = await context.io.prompt(
			"Repos to add webhooks to (owner/name or owner/*, comma-separated): ",
		);
		given = answer.split(",").map((repo) => repo.trim());
	}
	const repos = [...new Set(given.filter(Boolean))];
	for (const repo of repos) {
		const org = `${repo.split("/")[0]}/*`;
		if (repo !== org && repos.includes(org)) {
			// GitHub sends each event through both hooks, under different delivery ids.
			context.status({
				message: `${repo} is already covered by ${org}, so its events will arrive twice`,
				repo,
			});
		}
	}
	if (repos.length === 0) {
		throw new CliError("no repos to set up", {
			fix: "Pass --repos owner/name or --repos owner/*",
			exitCode: exitCodes.usage,
		});
	}
	return repos;
}

async function confirm(context: Context, yes: boolean, question: string): Promise<void> {
	if (yes) return;
	if (!context.io.prompt) {
		throw new CliError("setup can't ask to confirm without a terminal", {
			fix: "Pass --yes",
			exitCode: exitCodes.usage,
		});
	}
	const answer = await context.io.prompt(`${question} [y/N] `);
	if (!/^y(es)?$/i.test(answer.trim())) throw new CliError("stopped, nothing deployed");
}

/**
 * Secrets take a moment to reach every Cloudflare location after wrangler sets them. Until
 * then a hub that had others, from a config.json that was lost, refuses the new admin token
 * and the pings signed with the new webhook secret. So this waits for the hub's
 * fingerprints to match the values just set, not merely for some value to be there.
 */
async function waitForSecrets(
	context: Context,
	hub: string,
	secrets: Record<SecretName, string>,
	timeoutMs: number,
): Promise<Health> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		// Past the deadline, this is the last try, and whatever's wrong is the error.
		const last = Date.now() >= deadline;
		const health = await fetchHealth(hub, context.io.signal).catch((error: unknown) => {
			// A brand-new workers.dev name can take a few seconds to resolve.
			if (!last) return undefined;
			throw error;
		});
		const problems = health ? await secretProblems(health, secrets) : [];
		if (health && problems.length === 0) return health;
		if (last) {
			throw new CliError("the hub's secrets haven't updated", {
				why: `After ${timeoutMs / 1000}s, ${paths.health} still says ${problems.join(" and ")}`,
				fix: "Run `rly setup --yes` again",
			});
		}
		await sleep(1000, undefined, { signal: context.io.signal });
	}
}

/**
 * Keeps the token in config.json unless the hub refuses it, and gives it new repos in
 * place. Issuing a new one would close this machine's running mirror.
 */
async function machineToken(
	context: Context,
	admin: Admin,
	config: Config,
	name: string,
	repos: string[],
	timeoutMs: number,
): Promise<{ value: string; issued: boolean }> {
	const current = (await listTokens(admin)).find((token) => token.name === name);
	const known = config.owner?.hub === admin.hub ? config.owner.token : undefined;
	if (current && known && !(await refused(context, { hub: admin.hub, token: known }, timeoutMs))) {
		const sameRepos =
			current.repos.length === repos.length && repos.every((repo) => current.repos.includes(repo));
		if (!sameRepos) {
			await setTokenRepos(admin, name, repos);
			context.status({
				message: `token ${name} now reads ${repos.join(", ")}`,
				step: "token",
				name,
			});
		}
		return { value: known, issued: false };
	}
	const issued = await putToken(admin, name, repos);
	context.status({ message: `created token ${name} for this machine`, step: "token", name });
	return { value: issued.token, issued: true };
}

/**
 * Whether the hub turned the token away. A dropped socket or a slow hub isn't a refusal,
 * and rotating the token then would only close the mirror for nothing.
 */
async function refused(
	context: Context,
	connection: Connection,
	timeoutMs: number,
): Promise<boolean> {
	try {
		await checkConnection(connection, context.io.signal, timeoutMs);
		return false;
	} catch (error) {
		if (error instanceof TokenRefused) return true;
		context.status({
			message: `kept this machine's token without checking it: ${(error as Error).message}`,
			step: "token",
		});
		return false;
	}
}

/** Pings every hook once the stream is open, then waits for each ping to come through the hub. */
async function pingAll(
	context: Context,
	connection: Connection,
	hooks: { target: HookTarget; result: HookResult }[],
	timeoutMs: number,
): Promise<Set<number>> {
	const received = new Set<number>();
	if (hooks.length === 0) return received;
	const wanted = new Set(hooks.map(({ result }) => result.id));
	const signal = AbortSignal.any([context.io.signal, AbortSignal.timeout(timeoutMs)]);
	let pinged = false;
	for await (const item of subscribe({ ...connection, signal })) {
		if (item.type === "ready") {
			// Ping once, on the first connection. A reconnect replays what it missed.
			if (!pinged) await pingEach(context, hooks, wanted);
			pinged = true;
			if (wanted.size === 0) break;
			continue;
		}
		const { event } = item;
		if (event.kind === "ping" && event.id !== undefined && wanted.has(event.id)) {
			received.add(event.id);
			if (received.size === wanted.size) break;
		}
	}
	return received;
}

/** Pings each hook, and stops waiting for the ones GitHub wouldn't ping. */
async function pingEach(
	context: Context,
	hooks: { target: HookTarget; result: HookResult }[],
	wanted: Set<number>,
): Promise<void> {
	for (const { target, result } of hooks) {
		try {
			await pingHook(context.io, target, result.id);
		} catch (error) {
			wanted.delete(result.id);
			context.status({
				message: `${target.spec}: couldn't ping: ${(error as Error).message}`,
				repo: target.spec,
			});
		}
	}
}

/** A token name from this machine's name, which the hub's token names allow. */
export function machineTokenName(name = hostname()): string {
	const cleaned = name
		.toLowerCase()
		.replace(/\.local$/, "")
		.replace(/[^a-z\d._-]+/g, "-")
		.replace(/^[^a-z\d]+/, "")
		.slice(0, 64);
	return cleaned || "machine";
}

function log(fields: Record<string, unknown>): void {
	createLogger(fields).emit();
}
