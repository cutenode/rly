import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { CliError } from "./errors.ts";

/** Where rly keeps things, from the XDG variables when they're set. */
export interface Dirs {
	/** `~/.config/rly`: config.json, readable only by you. */
	config: string;
	/** `~/.local/state/rly`: the mirror's lock, cursor, events and logs. */
	state: string;
}

export function dirsFrom(env: NodeJS.ProcessEnv): Dirs {
	const home = env.HOME ?? homedir();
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
	 * admin token never leave this file and the Worker's secrets.
	 */
	owner: v.optional(
		v.object({
			workerName: v.string(),
			accountId: v.optional(v.string()),
			webhookSecret: v.string(),
			adminToken: v.string(),
			/** Repos and orgs the hub's webhooks are on: `owner/name` or `owner/*`. */
			repos: v.array(v.string()),
		}),
	),
});

export type Config = v.InferOutput<typeof configSchema>;

export async function readConfig(dirs: Dirs): Promise<Config> {
	const file = join(dirs.config, "config.json");
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return {};
	}
	const parsed = v.safeParse(configSchema, JSON.parse(text));
	if (!parsed.success) {
		throw new CliError(`${file} isn't a valid rly config`, {
			why: v.summarize(parsed.issues),
		});
	}
	return parsed.output;
}

export interface Connection {
	hub: string;
	token: string;
}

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
			fix: "Pass --hub and --token, set RLY_HUB and RLY_TOKEN, or add them to ~/.config/rly/config.json",
		});
	}
	return { hub: hub.replace(/\/+$/, ""), token };
}
