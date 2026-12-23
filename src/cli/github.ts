import { tmpdir } from "node:os";
import { summarizers } from "../events/kinds/index.ts";
import type { Io } from "./command.ts";
import { CliError, exitCodes } from "./errors.ts";
import { tail, type ProcResult } from "./proc.ts";

/**
 * Every event the hub summarizes, and workflow_run, which links jobs to their pull
 * requests. GitHub sends ping on its own and refuses it in a list.
 */
export const hookEvents: readonly string[] = [...summarizers.keys(), "workflow_run"]
	.filter((kind, index, all) => kind !== "ping" && all.indexOf(kind) === index)
	.toSorted();

/** Where a repo's or an org's hooks live in GitHub's API. */
export interface HookTarget {
	/** `owner/name` or `owner/*`, as the person wrote it. */
	spec: string;
	/** `repos/owner/name/hooks` or `orgs/owner/hooks`. */
	path: string;
	org: boolean;
}

const repoSpec = /^([\w.-]+)\/([\w.-]+|\*)$/;

export function hookTarget(spec: string): HookTarget {
	const match = repoSpec.exec(spec);
	if (!match) {
		throw new CliError(`"${spec}" isn't a repo or an org`, {
			fix: "Use owner/name for one repo, or owner/* for every repo in an org",
			exitCode: exitCodes.usage,
		});
	}
	const [, owner, name] = match;
	return name === "*"
		? { spec, path: `orgs/${owner}/hooks`, org: true }
		: { spec, path: `repos/${owner}/${name}/hooks`, org: false };
}

export interface Hook {
	id: number;
	active: boolean;
	events: string[];
	config: { url?: string; content_type?: string; insecure_ssl?: string };
}

export interface Delivery {
	id: number;
	delivered_at: string;
	status_code: number;
	status: string;
	event: string;
}

export interface HookResult {
	repo: string;
	id: number;
	/** `ok` when nothing GitHub shows had drifted. The secret is set again either way, since GitHub never shows it. */
	status: "created" | "updated" | "ok";
	/** What was wrong before: `active`, `events`, `content_type` or `insecure_ssl`. */
	drift: string[];
	/** Extra hooks to the same URL that were deleted, so each event arrives once. */
	removed: number;
}

/** Hooks on this repo or org that deliver to `url`. */
export async function findHooks(io: Io, target: HookTarget, url: string): Promise<Hook[]> {
	const hooks = (await gh(io, target, "GET", `${target.path}?per_page=100`)) as Hook[];
	return hooks.filter((hook) => hook.config.url === url);
}

/** What a hook differs in from the one setup makes. The secret can't be read, so it isn't here. */
export function hookDrift(hook: Hook): string[] {
	const events = new Set(hook.events);
	return [
		...(hook.active ? [] : ["active"]),
		...(events.size === hookEvents.length && hookEvents.every((e) => events.has(e))
			? []
			: ["events"]),
		...(hook.config.content_type === "json" ? [] : ["content_type"]),
		...(hook.config.insecure_ssl === "0" ? [] : ["insecure_ssl"]),
	];
}

/** Creates the hook, or sets an existing one back to how setup makes it, secret included. */
export async function ensureHook(
	io: Io,
	target: HookTarget,
	desired: { url: string; secret: string },
): Promise<HookResult> {
	const body = {
		active: true,
		events: hookEvents,
		config: { url: desired.url, content_type: "json", insecure_ssl: "0", secret: desired.secret },
	};
	const [existing, ...extras] = await findHooks(io, target, desired.url);
	if (!existing) {
		const created = (await gh(io, target, "POST", target.path, { name: "web", ...body })) as Hook;
		return { repo: target.spec, id: created.id, status: "created", drift: [], removed: 0 };
	}
	const drift = hookDrift(existing);
	await gh(io, target, "PATCH", `${target.path}/${existing.id}`, body);
	for (const extra of extras) await gh(io, target, "DELETE", `${target.path}/${extra.id}`);
	return {
		repo: target.spec,
		id: existing.id,
		status: drift.length > 0 ? "updated" : "ok",
		drift,
		removed: extras.length,
	};
}

/** Asks GitHub to send the hook a ping event. */
export async function pingHook(io: Io, target: HookTarget, id: number): Promise<void> {
	await gh(io, target, "POST", `${target.path}/${id}/pings`);
}

export async function lastDelivery(
	io: Io,
	target: HookTarget,
	id: number,
): Promise<Delivery | undefined> {
	const deliveries = (await gh(
		io,
		target,
		"GET",
		`${target.path}/${id}/deliveries?per_page=1`,
	)) as Delivery[];
	return deliveries[0];
}

/** `gh api` on a repo's or an org's hooks. */
async function gh(
	io: Io,
	target: HookTarget,
	method: string,
	path: string,
	body?: unknown,
): Promise<unknown> {
	const args = ["api", "--method", method, path, ...(body === undefined ? [] : ["--input", "-"])];
	const result = await runGh(io, args, body === undefined ? undefined : JSON.stringify(body));
	if (result.code === 0) return result.stdout.trim() ? (JSON.parse(result.stdout) as unknown) : {};
	const status = Number(/\(HTTP (\d+)\)/.exec(result.stderr)?.[1]);
	const whose = target.org ? `the ${target.spec.split("/")[0]} org` : target.spec;
	// Anything else, like a 5xx or no network, isn't GitHub saying no.
	const refused = [401, 403, 404].includes(status);
	const message = refused
		? `GitHub refused access to ${whose}'s webhooks`
		: `gh couldn't read or change ${whose}'s webhooks`;
	throw new CliError(message, {
		why: tail(result, 2),
		fix: ghFix(target, status),
	});
}

/**
 * Runs gh and returns how it ended, unless gh is missing or signed out, which throw with
 * their fix. `input` goes to stdin, so a secret never shows up in a process list.
 */
export async function runGh(io: Io, args: readonly string[], input?: string): Promise<ProcResult> {
	const result = await io.exec("gh", args, {
		// gh reads the git remote of the folder it runs in. rly names every repo itself.
		cwd: tmpdir(),
		env: io.env,
		...(input !== undefined && { input }),
	});
	if (result.code === 127) {
		throw new CliError("gh isn't installed", {
			fix: "Install it from https://cli.github.com, then run `gh auth login`",
		});
	}
	if (result.code === signedOutCode) {
		throw new CliError("gh isn't signed in to GitHub", { why: tail(result, 2), fix: signIn });
	}
	return result;
}

/** gh exits 4, with no HTTP status, when it has no login at all. */
const signedOutCode = 4;
const signIn = "Run `gh auth login`";

function ghFix(target: HookTarget, status: number): string {
	if (status === 401) return signIn;
	// GitHub answers 404 rather than 403 when the token can't see hooks.
	const refused = [403, 404].includes(status);
	if (target.org && refused) {
		return "Org webhooks need an org admin and the admin:org_hook scope: `gh auth refresh -h github.com -s admin:org_hook`";
	}
	if (refused) {
		return `Repo webhooks need admin rights on ${target.spec}. Check the name, and that \`gh auth status\` shows an admin account`;
	}
	return "Check `gh auth status`, then try again";
}
