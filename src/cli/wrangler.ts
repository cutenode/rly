import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import type { Io } from "./command.ts";
import { CliError } from "./errors.ts";
import { tail, type ProcResult } from "./proc.ts";

/** The wrangler setup and doctor run, through npx, so a client-only install never pulls it in. */
export const wranglerVersion = "4.171.0";

/** `npx --yes wrangler@<pinned>`: the command people run themselves, like `login`. */
export const wranglerCommand = `npx --yes wrangler@${wranglerVersion}`;

/**
 * What an API token needs to deploy the hub. Durable Objects and secrets come with
 * Workers Scripts; Account Settings lets wrangler find the account when --account-id
 * is left out.
 */
export const tokenScopes = [
	{ key: "workers_scripts", type: "edit", name: "Account > Workers Scripts > Edit" },
	{ key: "account_settings", type: "read", name: "Account > Account Settings > Read" },
] as const;

/** Cloudflare's token form with the scopes above filled in. */
export function tokenCreationUrl(accountId?: string): string {
	const url = new URL("https://dash.cloudflare.com/profile/api-tokens");
	url.searchParams.set(
		"permissionGroupKeys",
		JSON.stringify(tokenScopes.map(({ key, type }) => ({ key, type }))),
	);
	url.searchParams.set("accountId", accountId ?? "*");
	url.searchParams.set("zoneId", "all");
	url.searchParams.set("name", "rly");
	return url.href;
}

export function notSignedIn(accountId?: string): CliError {
	return new CliError("wrangler isn't signed in to Cloudflare", {
		why: "Deploying the hub needs a Cloudflare account",
		fix: `Run \`${wranglerCommand} login\` and approve it in the browser, or create a token at ${tokenCreationUrl(accountId)} and set CLOUDFLARE_API_TOKEN`,
	});
}

export interface Account {
	id: string;
	name: string;
}

const whoamiSchema = v.object({
	email: v.optional(v.string()),
	accounts: v.optional(v.array(v.object({ id: v.string(), name: v.string() })), []),
});

export type Whoami = v.InferOutput<typeof whoamiSchema>;

/** Who wrangler is signed in as, from its login or CLOUDFLARE_API_TOKEN. Undefined when neither works. */
export async function whoami(io: Io): Promise<Whoami | undefined> {
	const result = await inEmptyDir((cwd) => wrangler(io, ["whoami", "--json"], { cwd }));
	if (result.code !== 0) return undefined;
	// Anything wrangler prints around the JSON, like an update notice, is skipped.
	const json = result.stdout.slice(result.stdout.indexOf("{"), result.stdout.lastIndexOf("}") + 1);
	try {
		const parsed = v.safeParse(whoamiSchema, JSON.parse(json));
		return parsed.success ? parsed.output : undefined;
	} catch {
		return undefined;
	}
}

/** The account to deploy to: the one asked for, the one used before, or the only one there is. */
export function chooseAccount(who: Whoami, wanted: string | undefined): string {
	if (wanted !== undefined) {
		const listed = who.accounts.length === 0 || who.accounts.some((a) => a.id === wanted);
		if (listed) return wanted;
		throw new CliError(`wrangler can't see account ${wanted}`, {
			why: `It sees ${describeAccounts(who.accounts)}`,
			fix: "Pass one of those with --account-id, or sign in to the account you meant",
		});
	}
	const [only, ...others] = who.accounts;
	if (only && others.length === 0) return only.id;
	throw new CliError("pick a Cloudflare account", {
		why:
			who.accounts.length === 0
				? "wrangler's credentials list no accounts"
				: `wrangler sees ${describeAccounts(who.accounts)}`,
		fix: "Pass --account-id <id>",
	});
}

function describeAccounts(accounts: Account[]): string {
	return accounts.map((account) => `${account.id} (${account.name})`).join(", ");
}

export interface Deploy {
	/** The Worker's name, which becomes its workers.dev subdomain. */
	name: string;
	accountId: string;
}

/** Where the bundled hub lives: dist/hub, two folders up from both src/cli and dist/cli. */
const hubBundle = new URL("../../dist/hub/", import.meta.url);

/** Uploads the hub bundled at build time, then sets its secrets on stdin. Returns its URL. */
export async function deployHub(
	io: Io,
	target: Deploy,
	secrets: Record<string, string>,
	bundle = hubBundle,
): Promise<string> {
	let config: Record<string, unknown>;
	try {
		config = JSON.parse(await readFile(new URL("wrangler.json", bundle), "utf8")) as Record<
			string,
			unknown
		>;
	} catch {
		throw new CliError("this copy of rly has no hub bundle", {
			fix: "Reinstall @cutenode/rly. In a checkout, run `pnpm build` first",
		});
	}
	return inEmptyDir(async (dir) => {
		const configPath = join(dir, "wrangler.json");
		const main = fileURLToPath(new URL("worker.js", bundle));
		await writeFile(configPath, JSON.stringify({ ...config, name: target.name, main }));
		const outputPath = join(dir, "output.ndjson");
		const deployed = await wrangler(io, ["deploy", "--no-bundle", "--config", configPath], {
			cwd: dir,
			accountId: target.accountId,
			env: { WRANGLER_OUTPUT_FILE_PATH: outputPath },
		});
		if (deployed.code !== 0 && /workers\.dev subdomain/i.test(tail(deployed))) {
			throw new CliError("this Cloudflare account has no workers.dev subdomain yet", {
				why: tail(deployed),
				fix: `Pick one at https://dash.cloudflare.com/${target.accountId}/workers/onboarding, then run \`rly setup --yes\` again`,
			});
		}
		if (deployed.code !== 0) throw failed("deploy the hub", deployed);
		const url = deployedUrl(await readFile(outputPath, "utf8").catch(() => ""));
		if (url === undefined) {
			throw new CliError("wrangler deployed the hub but gave no URL", {
				why: "The Worker may have workers.dev turned off",
				fix: `Turn on its workers.dev route in the Cloudflare dashboard, then run \`rly setup --yes\` again`,
			});
		}
		const set = await wrangler(io, ["secret", "bulk", "--config", configPath], {
			cwd: dir,
			accountId: target.accountId,
			input: JSON.stringify(secrets),
		});
		if (set.code !== 0) throw failed("set the hub's secrets", set);
		return url;
	});
}

/**
 * Runs `use` in a new empty folder, removed after. wrangler runs there, never in the folder
 * rly was started from: it reads a wrangler config and .env from where it runs, which could
 * change the account it signs in as or what it deploys. It also leaves the package folder
 * read-only.
 */
async function inEmptyDir<T>(use: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), "rly-wrangler-"));
	try {
		return await use(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** The first http(s) target in wrangler's output file. Routes without a scheme are skipped. */
function deployedUrl(ndjson: string): string | undefined {
	for (const line of ndjson.split("\n")) {
		if (!line.trim()) continue;
		const entry = JSON.parse(line) as { type?: string; targets?: string[] };
		if (entry.type !== "deploy") continue;
		const url = entry.targets?.find((target) => /^https?:\/\//.test(target));
		if (url) return url.replace(/\/+$/, "");
	}
	return undefined;
}

function failed(what: string, result: ProcResult): CliError {
	return new CliError(`wrangler couldn't ${what}`, {
		why: tail(result),
		fix: `Fix what wrangler says above, then run \`rly setup --yes\` again`,
	});
}

function wrangler(
	io: Io,
	args: string[],
	options: { cwd: string; accountId?: string; input?: string; env?: Record<string, string> },
): Promise<ProcResult> {
	return io.exec("npx", ["--yes", `wrangler@${wranglerVersion}`, ...args], {
		cwd: options.cwd,
		...(options.input !== undefined && { input: options.input }),
		env: {
			...io.env,
			WRANGLER_SEND_METRICS: "false",
			...(options.accountId !== undefined && { CLOUDFLARE_ACCOUNT_ID: options.accountId }),
			...options.env,
		},
	});
}
