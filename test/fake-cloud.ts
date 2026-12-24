// Stand-ins for the two programs setup and doctor run: wrangler (through npx) and gh.
// They answer like the real ones, and the hub they "deploy" is the real one, so a ping
// GitHub sends here is signed, posted to the hub and comes back over its socket.
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { emitterEventNames } from "@octokit/webhooks";
import { sign } from "@octokit/webhooks-methods";
import type { SshKey } from "../src/cli/age.ts";
import type { Exec, ProcResult } from "../src/cli/proc.ts";
import { wranglerVersion } from "../src/cli/wrangler.ts";
import ping from "./fixtures/github/ping.json" with { type: "json" };
import { startRealHub, type RealHub } from "./real-hub.ts";

export interface Call {
	program: string;
	args: string[];
	cwd: string;
	input?: string;
	env?: NodeJS.ProcessEnv;
}

export interface FakeCloudflare {
	loggedIn: boolean;
	accounts: { id: string; name: string }[];
	/** The deployed hub, once `wrangler deploy` has run. */
	hub: RealHub | undefined;
	secrets: Record<string, string>;
	deploys: { name: string; accountId?: string; config: Record<string, unknown> }[];
	/** Makes `wrangler deploy` fail with this on stderr. */
	deployError: string | undefined;
	/** Makes `wrangler secret bulk` fail. */
	failSecrets: boolean;
	/** The hub answers only a moment after deploy returns, like a new workers.dev name. */
	slowStart: boolean;
	/** When set secrets reach the hub: now, a moment later, or never. */
	secretsLag: "none" | "late" | "never";
	/** What deploy says it deployed to, instead of the hub's URL. */
	targets?: string[];
	/** When false, deploy writes no output file, as a wrangler too old for one would. */
	writeOutput: boolean;
	/** What `whoami --json` prints, instead of the signed-in user. */
	whoamiStdout?: string;
}

interface StoredHook {
	id: number;
	active: boolean;
	events: string[];
	config: { url?: string; content_type?: string; insecure_ssl?: string; secret?: string };
	deliveries: {
		id: number;
		delivered_at: string;
		status_code: number;
		status: string;
		event: string;
	}[];
}

export interface FakeGitHub {
	/** Hooks by owner: `repos/owner/name` or `orgs/owner`. Only owners listed here exist for gh. */
	hooks: Map<string, StoredHook[]>;
	/** When false, GitHub records a ping as sent but it never reaches the hub, like a wrong URL. */
	deliver: boolean;
	/** When false, `gh` isn't installed. */
	installed: boolean;
	/** When false, gh's login has expired. */
	authed: boolean;
	/** When false, gh was never signed in, or was signed out. */
	signedIn: boolean;
	/** Makes ping requests fail. */
	failPings: boolean;
	/** Each user's public SSH keys, as `GET users/<user>/keys` lists them. Others are 404. */
	keys: Map<string, SshKey[]>;
	addOwner(owner: string): void;
	hooksOf(owner: string): StoredHook[];
	/** Delivers a ping as GitHub does, signed with the hook's secret. */
	sendPing(owner: string, hook: StoredHook): Promise<void>;
}

export interface FakeCloud {
	exec: Exec;
	calls: Call[];
	cloudflare: FakeCloudflare;
	github: FakeGitHub;
	dispose(): Promise<void>;
}

const ok = (stdout = ""): ProcResult => ({ code: 0, stdout, stderr: "" });
const ghError = (status: number, message: string): ProcResult => ({
	code: 1,
	stdout: JSON.stringify({ message }),
	stderr: `gh: ${message} (HTTP ${status})`,
});

export function fakeCloud(): FakeCloud {
	const calls: Call[] = [];
	let nextHookId = 100;
	let nextDeliveryId = 1;
	const cloudflare: FakeCloudflare = {
		loggedIn: true,
		accounts: [{ id: "account-1", name: "bnb's account" }],
		hub: undefined,
		secrets: {},
		deploys: [],
		deployError: undefined,
		failSecrets: false,
		slowStart: false,
		secretsLag: "none",
		writeOutput: true,
	};

	const github: FakeGitHub = {
		hooks: new Map(),
		deliver: true,
		installed: true,
		authed: true,
		signedIn: true,
		failPings: false,
		keys: new Map(),
		addOwner(owner) {
			github.hooks.set(owner, []);
		},
		hooksOf(owner) {
			return github.hooks.get(owner) ?? [];
		},
		async sendPing(owner, hook) {
			const body = JSON.stringify({
				...ping,
				hook_id: hook.id,
				hook: {
					...ping.hook,
					id: hook.id,
					type: owner.startsWith("orgs/") ? "Organization" : "Repository",
				},
				...(owner.startsWith("orgs/")
					? { repository: undefined, organization: { login: owner.split("/")[1] } }
					: { repository: { ...ping.repository, full_name: owner.slice("repos/".length) } }),
			});
			let status = 0;
			if (github.deliver && hook.config.url) {
				const response = await fetch(hook.config.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-GitHub-Event": "ping",
						"X-GitHub-Delivery": randomUUID(),
						"X-Hub-Signature-256": await sign(hook.config.secret ?? "", body),
					},
					body,
				}).catch(() => undefined);
				status = response?.status ?? 0;
			}
			hook.deliveries.unshift({
				id: nextDeliveryId++,
				delivered_at: new Date().toISOString(),
				status_code: status,
				status: status >= 200 && status < 300 ? "OK" : "Invalid HTTP Response",
				event: "ping",
			});
		},
	};

	async function wrangler(
		args: string[],
		input: string | undefined,
		env: NodeJS.ProcessEnv,
	): Promise<ProcResult> {
		if (args[0] === "whoami") {
			if (!cloudflare.loggedIn) return { code: 1, stdout: '{"loggedIn":false}', stderr: "" };
			if (cloudflare.whoamiStdout !== undefined) return ok(cloudflare.whoamiStdout);
			return ok(
				JSON.stringify({
					loggedIn: true,
					authType: "OAuth Token",
					email: "bnb@example.com",
					accounts: cloudflare.accounts,
				}),
			);
		}
		const configPath = args[args.indexOf("--config") + 1] ?? "";
		const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
		if (args[0] === "deploy") {
			if (cloudflare.deployError !== undefined)
				return { code: 1, stdout: "", stderr: cloudflare.deployError };
			await readFile(String(config.main));
			cloudflare.deploys.push({
				name: String(config.name),
				...(env.CLOUDFLARE_ACCOUNT_ID !== undefined && { accountId: env.CLOUDFLARE_ACCOUNT_ID }),
				config,
			});
			let url = cloudflare.hub?.url;
			if (url === undefined && cloudflare.slowStart) {
				const port = await freePort();
				url = `http://127.0.0.1:${port}`;
				setTimeout(() => {
					void startRealHub(cloudflare.secrets, port).then((hub) => (cloudflare.hub = hub));
				}, 1200);
			} else if (url === undefined) {
				cloudflare.hub = await startRealHub(cloudflare.secrets);
				url = cloudflare.hub.url;
			}
			const output = env.WRANGLER_OUTPUT_FILE_PATH;
			if (output && cloudflare.writeOutput) {
				await writeFile(
					output,
					`${JSON.stringify({ type: "wrangler-session", version: 1 })}\n${JSON.stringify({ type: "deploy", version: 1, targets: cloudflare.targets ?? [`${url}/`] })}\n`,
				);
			}
			return ok("Deployed rly triggers");
		}
		if (args[0] === "secret" && args[1] === "bulk") {
			cloudflare.secrets = {
				...cloudflare.secrets,
				...(JSON.parse(input ?? "{}") as Record<string, string>),
			};
			if (cloudflare.failSecrets)
				return { code: 1, stdout: "", stderr: "✘ [ERROR] Worker not found" };
			const apply = () => cloudflare.hub?.setSecrets(cloudflare.secrets);
			if (cloudflare.secretsLag === "none") await apply();
			if (cloudflare.secretsLag === "late") setTimeout(() => void apply(), 1200);
			return ok("✨ Successfully created secret for key: WEBHOOK_SECRET");
		}
		return { code: 1, stdout: "", stderr: `unknown wrangler command ${args.join(" ")}` };
	}

	async function gh(args: string[], input: string | undefined): Promise<ProcResult> {
		if (!github.signedIn) {
			// What gh 2.x prints, and its exit code, when it has no login. No request is made.
			return {
				code: 4,
				stdout: "",
				stderr:
					"To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n",
			};
		}
		if (!github.authed) return ghError(401, "Bad credentials");
		const method = args[args.indexOf("--method") + 1] ?? "GET";
		const path = args[3] ?? "";
		const [route = ""] = path.split("?");
		const keysOf = /^users\/([^/]+)\/keys$/.exec(route)?.[1];
		if (keysOf !== undefined) {
			const keys = github.keys.get(keysOf);
			return keys ? ok(JSON.stringify(keys)) : ghError(404, "Not Found");
		}
		const match =
			/^(repos\/[^/]+\/[^/]+|orgs\/[^/]+)\/hooks(?:\/(\d+))?(?:\/(pings|deliveries))?$/.exec(route);
		const owner = match?.[1];
		const hooks = owner === undefined ? undefined : github.hooks.get(owner);
		if (!match || !owner || !hooks) return ghError(404, "Not Found");
		const id = match[2] === undefined ? undefined : Number(match[2]);
		const hook = hooks.find((candidate) => candidate.id === id);
		const body = input ? (JSON.parse(input) as Partial<StoredHook> & { name?: string }) : {};
		const shown = (stored: StoredHook) => ({
			id: stored.id,
			active: stored.active,
			events: stored.events,
			config: { ...stored.config, ...(stored.config.secret && { secret: "********" }) },
		});
		if (id === undefined) {
			if (method === "GET") return ok(JSON.stringify(hooks.map(shown)));
			const unknown = body.events?.filter(
				(event) => !(emitterEventNames as readonly string[]).includes(event),
			);
			if (unknown?.length) return ghError(422, `Validation Failed: ${unknown.join(", ")}`);
			const created: StoredHook = {
				id: nextHookId++,
				active: body.active ?? true,
				events: body.events ?? ["push"],
				config: body.config ?? {},
				deliveries: [],
			};
			hooks.push(created);
			// GitHub pings every new hook on its own.
			await github.sendPing(owner, created);
			return ok(JSON.stringify(shown(created)));
		}
		if (!hook) return ghError(404, "Not Found");
		if (match[3] === "pings") {
			if (github.failPings) return ghError(500, "Server Error");
			await github.sendPing(owner, hook);
			return ok();
		}
		if (match[3] === "deliveries") return ok(JSON.stringify(hook.deliveries.slice(0, 1)));
		if (method === "PATCH") {
			Object.assign(hook, {
				...(body.active !== undefined && { active: body.active }),
				...(body.events && { events: body.events }),
				...(body.config && { config: body.config }),
			});
			return ok(JSON.stringify(shown(hook)));
		}
		if (method === "DELETE") {
			hooks.splice(hooks.indexOf(hook), 1);
			return ok();
		}
		return ghError(404, "Not Found");
	}

	const exec: Exec = async (program, args, options) => {
		const call: Call = {
			program,
			args: [...args],
			cwd: options.cwd,
			...(options.input !== undefined && { input: options.input }),
			...(options.env && { env: options.env }),
		};
		calls.push(call);
		if (program === "npx" && args[0] === "--yes" && args[1] === `wrangler@${wranglerVersion}`) {
			return wrangler(args.slice(2), options.input, options.env ?? {});
		}
		if (program === "gh" && args[0] === "api" && github.installed)
			return gh([...args], options.input);
		return { code: 127, stdout: "", stderr: `spawn ${program} ENOENT` };
	};

	return {
		exec,
		calls,
		cloudflare,
		github,
		dispose: async () => {
			await cloudflare.hub?.dispose();
		},
	};
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise((resolve) => server.close(resolve));
	return port;
}
