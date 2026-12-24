import { createLogger } from "evlog";
import { paths, type Health, type SecretName } from "../events/protocol.ts";
import { checkConnection, TokenRefused } from "./client.ts";
import type { Context } from "./command.ts";
import {
	noConfigFix,
	readConfig,
	resolveConnection,
	type Config,
	type Connection,
} from "./config.ts";
import { CliError } from "./errors.ts";
import { findHooks, hookDrift, hookTarget, lastDelivery, type HookTarget } from "./github.ts";
import { fetchHealth, secretProblems } from "./hub-api.ts";
import { serviceLog, serviceState } from "./launchd.ts";
import { runningMirror } from "./state.ts";
import { version } from "./version.ts";
import { notSignedIn, whoami } from "./wrangler.ts";

export type CheckStatus = "ok" | "warn" | "fail";

/** One line of the report. The shape is stable: agents read it with --json. */
export interface Check {
	/** cloudflare, config, deploy, secrets, token, hook, delivery or mirror. */
	name: string;
	status: CheckStatus;
	detail: string;
	/** What to run, or do, to fix it. Only on warn and fail. */
	fix?: string;
	/** The hub the check is about, on every check but cloudflare and config. */
	hub?: string;
	/** For hook and delivery: the repo or org. */
	repo?: string;
}

export interface Report {
	/** False when any check failed. Warnings don't count. */
	ok: boolean;
	hubs: {
		/** The hub this machine deployed with `rly setup`, if any. */
		own?: string;
		/** The hub tail, wait and mirror read: the own one, or one joined with `setup --connect`. */
		reads?: string;
	};
	checks: Check[];
}

const redeploy = "Run `rly setup --yes`";
const askOwner = "Ask the hub's owner to run `rly setup --yes`";

/**
 * Checks each piece in the order setup builds them, and names the fix for anything broken:
 * first the hub this machine owns and its hooks, then the hub it reads, when that's another.
 */
export async function diagnose(context: Context, timeoutMs: number): Promise<Report> {
	const checks: Check[] = [];
	const limit = () => AbortSignal.any([context.io.signal, AbortSignal.timeout(timeoutMs)]);
	const config = await readConfig(context.dirs);
	const own = config.owner?.hub;
	if (config.owner) {
		checks.push(await checkCloudflare(context, config));
		if (own) {
			const secrets = {
				WEBHOOK_SECRET: config.owner.webhookSecret,
				ADMIN_TOKEN: config.owner.adminToken,
			};
			checks.push(...(await checkHub(own, secrets, limit())));
			for (const repo of config.owner.repos) {
				const hookChecks = await checkHook(context, hookTarget(repo), own);
				checks.push(...hookChecks.map((check) => ({ ...check, hub: own })));
			}
		} else {
			checks.push({
				name: "deploy",
				status: "fail",
				detail: "setup hasn't deployed a hub yet",
				fix: redeploy,
			});
		}
	}

	let connection: Connection;
	try {
		connection = resolveConnection(context.globals, context.io.env, config);
	} catch (error) {
		checks.push({
			name: "config",
			status: "fail",
			detail: (error as CliError).message,
			fix: config.owner ? redeploy : noConfigFix,
		});
		return report(checks, { ...(own && { own }) });
	}
	if (connection.hub !== own) {
		checks.push(...(await checkHub(connection.hub, undefined, limit())));
	}
	checks.push({ ...(await checkToken(context, connection, own, timeoutMs)), hub: connection.hub });
	checks.push({ ...(await checkMirror(context, connection)), hub: connection.hub });
	return report(checks, { ...(own && { own }), reads: connection.hub });
}

function report(checks: Check[], hubs: Report["hubs"]): Report {
	const result = { ok: checks.every((check) => check.status !== "fail"), hubs, checks };
	createLogger({ doctor: result }).emit();
	return result;
}

/**
 * The deploy, then its secrets. Only the owner can fix either, and only the owner knows
 * the secrets, so `expected` is given for the hub this machine deployed.
 */
async function checkHub(
	hub: string,
	expected: Record<SecretName, string> | undefined,
	signal: AbortSignal,
): Promise<Check[]> {
	const checks: Check[] = [];
	const owned = expected !== undefined;
	const health = await checkDeploy(hub, owned, checks, signal);
	if (health) checks.push(await checkSecrets(health, expected));
	return checks.map((check) => ({ ...check, hub }));
}

async function checkCloudflare(context: Context, config: Config): Promise<Check> {
	const who = await whoami(context.io);
	if (!who) {
		return {
			name: "cloudflare",
			status: "fail",
			detail: "wrangler isn't signed in",
			fix: notSignedIn(config.owner?.accountId).fix ?? "",
		};
	}
	return {
		name: "cloudflare",
		status: "ok",
		detail: `signed in${who.email ? ` as ${who.email}` : ""}`,
	};
}

async function checkDeploy(
	hub: string,
	owned: boolean,
	checks: Check[],
	signal: AbortSignal,
): Promise<Health | undefined> {
	try {
		const health = await fetchHealth(hub, signal);
		const same = health.version === version;
		checks.push({
			name: "deploy",
			status: same ? "ok" : "warn",
			detail: same
				? `rly ${health.version} at ${hub}`
				: `the hub runs rly ${health.version}, this CLI is rly ${version}`,
			...(!same && { fix: owned ? redeploy : askOwner }),
		});
		return health;
	} catch (error) {
		const { message, fix } = error as CliError;
		checks.push({
			name: "deploy",
			status: "fail",
			detail: message,
			fix: owned ? redeploy : (fix ?? askOwner),
		});
		return undefined;
	}
}

async function checkSecrets(
	health: Health,
	expected: Record<SecretName, string> | undefined,
): Promise<Check> {
	const problems = await secretProblems(health, expected);
	if (problems.length === 0) {
		const detail = `WEBHOOK_SECRET and ADMIN_TOKEN are set${expected ? " and match config.json" : ""}`;
		return { name: "secrets", status: "ok", detail };
	}
	return {
		name: "secrets",
		status: "fail",
		detail: problems.join(" and "),
		fix: expected ? redeploy : askOwner,
	};
}

async function checkToken(
	context: Context,
	connection: Connection,
	own: string | undefined,
	timeoutMs: number,
): Promise<Check> {
	try {
		const ready = await checkConnection(connection, context.io.signal, timeoutMs);
		return { name: "token", status: "ok", detail: `connected, newest event #${ready.seq}` };
	} catch (error) {
		const refusedOwn = error instanceof TokenRefused && connection.hub === own;
		const { message, fix } = refusedOwn ? error.forOwner() : (error as CliError);
		return { name: "token", status: "fail", detail: message, ...(fix && { fix }) };
	}
}

async function checkHook(context: Context, target: HookTarget, hub: string): Promise<Check[]> {
	const repo = target.spec;
	const fixHook = `Run \`rly setup --repos ${repo} --yes\``;
	try {
		const [hook] = await findHooks(context.io, target, hub + paths.webhook);
		if (!hook) {
			return [
				{
					name: "hook",
					repo,
					status: "fail",
					detail: `no webhook points at ${hub}${paths.webhook}`,
					fix: fixHook,
				},
			];
		}
		const drift = hookDrift(hook);
		const hookCheck: Check =
			drift.length === 0
				? { name: "hook", repo, status: "ok", detail: `${hook.id}` }
				: {
						name: "hook",
						repo,
						status: "fail",
						detail: `${hook.id} has changed settings: ${drift.join(", ")}`,
						fix: fixHook,
					};
		return [hookCheck, await checkDelivery(context, target, hook.id)];
	} catch (error) {
		const { message, fix } = error as CliError;
		return [{ name: "hook", repo, status: "fail", detail: message, ...(fix && { fix }) }];
	}
}

async function checkDelivery(context: Context, target: HookTarget, id: number): Promise<Check> {
	const repo = target.spec;
	const ping = `gh api --method POST ${target.path}/${id}/pings`;
	const delivery = await lastDelivery(context.io, target, id);
	if (!delivery)
		return {
			name: "delivery",
			repo,
			status: "warn",
			detail: "no deliveries yet",
			fix: `Run \`${ping}\``,
		};
	const what = `${delivery.event} at ${delivery.delivered_at}`;
	if (delivery.status_code >= 200 && delivery.status_code < 300) {
		return { name: "delivery", repo, status: "ok", detail: `${delivery.status_code} for ${what}` };
	}
	// 401: GitHub signs with another secret than the hub's. 503: the hub has none.
	const secretTrouble = delivery.status_code === 401 || delivery.status_code === 503;
	return {
		name: "delivery",
		repo,
		status: "fail",
		detail: `${delivery.status_code || "no response"} for ${what}`,
		fix: secretTrouble
			? redeploy
			: `If the deploy check failed, fix that first. Then run \`${ping}\``,
	};
}

/**
 * Whether a mirror runs and, on macOS, whether launchd brings it back. A mirror that dies
 * quietly leaves every agent connecting on its own, so an unsupervised one warns and a
 * supervised one that isn't connected fails.
 */
async function checkMirror(context: Context, connection: Connection): Promise<Check> {
	const [mirror, service] = await Promise.all([
		runningMirror(context.dirs, connection),
		serviceState(context.io),
	]);
	const supervised = service?.installed === true && service.loaded;
	const install = "Run `rly mirror --install` so launchd keeps it running";
	if (mirror) {
		const at = mirror.seq === undefined ? "no events yet" : `at #${mirror.seq}`;
		if (!service || supervised) {
			return {
				name: "mirror",
				status: "ok",
				detail: `running${supervised ? " under launchd" : ""}, ${at}`,
			};
		}
		return {
			name: "mirror",
			status: "warn",
			detail: `running, ${at}, but nothing restarts it after a crash or reboot`,
			fix: "Stop it, then run `rly mirror --install` so launchd keeps it running",
		};
	}
	if (service?.installed) {
		const why = service.loaded
			? `launchd's job isn't connected (last exit code ${service.lastExit ?? "unknown"})`
			: "launchd's job is installed but not loaded";
		return {
			name: "mirror",
			status: "fail",
			detail: `no mirror running: ${why}`,
			fix: `Read ${serviceLog(context.dirs)}, then run \`rly mirror --install\` again`,
		};
	}
	return {
		name: "mirror",
		status: "warn",
		detail: "no mirror running, so tail and wait each connect on their own",
		fix: service ? install : "Run `rly mirror` and leave it running",
	};
}
