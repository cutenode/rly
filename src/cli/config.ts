import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { CliError } from "./errors.ts";
import { makePrivateDir, writePrivate } from "./private.ts";

/** Where rly keeps things, from the XDG variables when they're set. */
export interface Dirs {
	/** `~/.config/rly`: config.json, readable only by you. */
	config: string;
	/** `~/.local/state/rly`: the mirror's lock, cursor, events and logs. */
	state: string;
}

export const homeFrom = (env: NodeJS.ProcessEnv): string => env.HOME ?? homedir();

export function dirsFrom(env: NodeJS.ProcessEnv): Dirs {
	const home = homeFrom(env);
	return {
		config: join(env.XDG_CONFIG_HOME || join(home, ".config"), "rly"),
		state: join(env.XDG_STATE_HOME || join(home, ".local", "state"), "rly"),
	};
}

const configSchema = v.object({
	/** The hub's base URL, like https://rly.example.workers.dev. */
	hub: v.optional(v.pipe(v.string(), v.url())),
	/** This machine's client token. */
	token: v.optional(v.string()),
	/**
	 * Only on the hub owner's machine, written by `rly setup`. The webhook secret and
	 * admin token never leave this file and the Worker's secrets. The top-level hub is the
	 * one this machine reads, which can be someone else's after `setup --connect`.
	 */
	owner: v.optional(
		v.object({
			/** The hub setup deployed. The admin token only ever goes here. */
			hub: v.optional(v.pipe(v.string(), v.url())),
			/** This machine's token on that hub, which setup uses to watch for pings. */
			token: v.optional(v.string()),
			workerName: v.string(),
			accountId: v.optional(v.string()),
			webhookSecret: v.string(),
			adminToken: v.string(),
			/** Repos and orgs the hub's webhooks are on: `owner/name` or `owner/*`. */
			repos: v.array(v.string()),
			/** The name of this machine's client token, so a rerun can keep it. */
			tokenName: v.optional(v.string()),
		}),
	),
	/**
	 * Your checkouts by repo, like `{"cutenode/rly": "~/GitHub/cutenode/rly"}`. rly reads their
	 * worktrees to show the one each pull request is checked out in.
	 */
	local: v.optional(v.record(v.string(), v.string())),
	/**
	 * Commands to run with sh when a pull request the store saw open merges or closes, once
	 * each. They get RLY_EVENT, RLY_REPO, RLY_PR, RLY_BRANCH, RLY_HEAD, RLY_WORKTREE and
	 * RLY_CHECKOUT.
	 */
	on: v.optional(v.object({ merged: v.optional(v.string()), closed: v.optional(v.string()) })),
});

export type Config = v.InferOutput<typeof configSchema>;

export function configFile(dirs: Dirs): string {
	return join(dirs.config, "config.json");
}

export async function readConfig(dirs: Dirs): Promise<Config> {
	const file = configFile(dirs);
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return {};
	}
	const invalid = (why: string) =>
		new CliError(`${file} isn't a valid rly config`, {
			why,
			fix: "Fix the file, or delete it and run `rly setup` again",
		});
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch (error) {
		throw invalid((error as SyntaxError).message);
	}
	const parsed = v.safeParse(configSchema, json);
	if (!parsed.success) throw invalid(v.summarize(parsed.issues));
	return parsed.output;
}

/** Writes config.json readable only by you, since it can hold the hub's secrets. */
export async function writeConfig(dirs: Dirs, config: Config): Promise<string> {
	const file = configFile(dirs);
	await makePrivateDir(dirs.config);
	await writePrivate(file, `${JSON.stringify(config, null, "\t")}\n`);
	return file;
}

export interface Connection {
	hub: string;
	token: string;
}

/** How to join a hub. The token goes in RLY_TOKEN, since other processes can see --token. */
export function joinCommand(hub = "<hub url>"): string {
	return `RLY_TOKEN=<token> rly setup --connect ${hub}`;
}

export const joinFix = `Run \`${joinCommand()}\` with a token from the hub's owner`;

/** For a machine with no hub or token yet. */
export const noConfigFix = `Run \`rly setup\`, or \`${joinCommand()}\` to join a hub`;

/** For a hub that doesn't answer, or isn't a hub. */
export const checkHubFix = "Check the hub URL, or ask the hub's owner to run `rly setup --yes`";

/** Flags beat RLY_HUB and RLY_TOKEN, which beat config.json. */
export function resolveConnection(
	flags: { hub?: string | undefined; token?: string | undefined },
	env: NodeJS.ProcessEnv,
	config: Config,
): Connection {
	// An empty variable counts as unset.
	const hub = flags.hub || env.RLY_HUB || config.hub;
	const token = flags.token || env.RLY_TOKEN || config.token;
	if (!hub || !token) {
		throw new CliError(`no ${hub ? "token" : "hub"} configured`, {
			fix: noConfigFix,
		});
	}
	return { hub: hub.replace(/\/+$/, ""), token };
}
