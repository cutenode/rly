import { readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { emitterEventNames } from "@octokit/webhooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeHome, runCli, type CliHome } from "../../test/cli.ts";
import { fakeCloud, type FakeCloud } from "../../test/fake-cloud.ts";
import { goodToken, startFakeHub } from "../../test/fake-hub.ts";
import { secretFingerprint, type TokenInfo } from "../events/protocol.ts";
import { checkConnection, subscribe } from "./client.ts";
import { writeConfig, type Config } from "./config.ts";
import { hookEvents } from "./github.ts";
import { fetchHealth } from "./hub-api.ts";
import type { Report } from "./doctor.ts";
import type { SetupResult } from "./setup.ts";
import { machineTokenName } from "./setup.ts";
import { tokenCreationUrl, wranglerVersion } from "./wrangler.ts";

let cloud: FakeCloud;
let home: CliHome;

beforeEach(async () => {
	cloud = fakeCloud();
	cloud.github.addOwner("repos/cutenode/nodevu");
	home = await makeHome();
});

afterEach(async () => {
	await cloud.dispose();
});

const setup = (
	args: string[],
	options: Parameters<typeof runCli>[1] extends infer O ? Partial<O> : never = {},
) => runCli(["setup", ...args], { home, exec: cloud.exec, ...options });

async function savedConfig(): Promise<Config> {
	return JSON.parse(await readFile(join(home.configDir, "config.json"), "utf8")) as Config;
}

describe("rly setup", () => {
	it("should deploy the hub, add a hook and see its ping, with no questions asked", async () => {
		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--json"]);

		// Assert
		expect(result.code).toBe(0);
		const output = result.json<SetupResult>();
		const config = await savedConfig();
		const [hook] = cloud.github.hooksOf("repos/cutenode/nodevu");
		expect(output.hooks).toEqual([
			{
				repo: "cutenode/nodevu",
				id: hook?.id,
				status: "created",
				drift: [],
				removed: 0,
				ping: "received",
			},
		]);
		expect(hook).toMatchObject({
			active: true,
			events: hookEvents,
			config: {
				url: `${output.hub}/webhook`,
				content_type: "json",
				insecure_ssl: "0",
				secret: config.owner?.webhookSecret,
			},
		});
		expect(config).toMatchObject({
			hub: output.hub,
			owner: { workerName: "rly", accountId: "account-1", repos: ["cutenode/nodevu"] },
		});
		expect(await fetchHealth(output.hub)).toMatchObject({
			secrets: {
				WEBHOOK_SECRET: await secretFingerprint(config.owner?.webhookSecret ?? ""),
				ADMIN_TOKEN: await secretFingerprint(config.owner?.adminToken ?? ""),
			},
		});
		expect(
			await checkConnection(
				{ hub: output.hub, token: config.token ?? "" },
				new AbortController().signal,
				5000,
			),
		).toMatchObject({ type: "ready" });
	});

	it("should keep the secrets off the command line and out of its output", async () => {
		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		const { owner } = await savedConfig();
		const secrets = [owner?.webhookSecret ?? "missing", owner?.adminToken ?? "missing"];
		const bulk = cloud.calls.find((call) => call.args.includes("bulk"));
		expect(JSON.parse(bulk?.input ?? "{}")).toEqual({
			WEBHOOK_SECRET: secrets[0],
			ADMIN_TOKEN: secrets[1],
		});
		for (const secret of secrets) {
			expect(cloud.calls.some((call) => call.args.join(" ").includes(secret))).toBe(false);
			expect(result.stdout + result.stderr).not.toContain(secret);
		}
	});

	it("should write a config only its owner can read", async () => {
		// Act
		await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect((await stat(join(home.configDir, "config.json"))).mode & 0o777).toBe(0o600);
	});

	it("should deploy the bundled hub without bundling, through the pinned wrangler", async () => {
		// Act
		await setup(["--repos", "cutenode/nodevu", "--yes", "--name", "rly-bnb"]);

		// Assert
		const deploy = cloud.calls.find((call) => call.args.includes("deploy"));
		expect(deploy?.args.slice(0, 4)).toEqual([
			"--yes",
			`wrangler@${wranglerVersion}`,
			"deploy",
			"--no-bundle",
		]);
		expect(deploy?.env?.CLOUDFLARE_ACCOUNT_ID).toBe("account-1");
		expect(cloud.cloudflare.deploys[0]).toMatchObject({
			name: "rly-bnb",
			config: {
				main: expect.stringMatching(/dist\/hub\/worker\.js$/),
				durable_objects: expect.anything(),
			},
		});
	});

	it("should run wrangler in a new empty folder and gh in the temp folder", async () => {
		// Act
		await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		// The tests run from this repo, whose wrangler.jsonc wrangler would otherwise read.
		const wrangler = cloud.calls.filter((call) => call.program === "npx");
		const gh = cloud.calls.filter((call) => call.program === "gh");
		expect(wrangler.map((call) => call.args[2])).toEqual(["whoami", "deploy", "secret"]);
		for (const call of wrangler) expect(call.cwd).toContain(join(tmpdir(), "rly-wrangler-"));
		expect(gh.length).toBeGreaterThan(0);
		for (const call of gh) expect(call.cwd).toBe(tmpdir());
	});

	it("should change nothing but the deploy when run again", async () => {
		// Arrange
		const first = (
			await setup(["--repos", "cutenode/nodevu", "--yes", "--json"])
		).json<SetupResult>();
		const before = await savedConfig();

		// Act
		const again = await setup(["--yes", "--json"]);

		// Assert
		expect(again.code).toBe(0);
		const second = again.json<SetupResult>();
		expect(await savedConfig()).toEqual(before);
		expect(second.token).toEqual({ name: first.token.name, issued: false });
		expect(second.hooks).toEqual([
			expect.objectContaining({ status: "ok", drift: [], ping: "received" }),
		]);
		expect(cloud.github.hooksOf("repos/cutenode/nodevu")).toHaveLength(1);
		expect(cloud.cloudflare.secrets).toEqual({
			WEBHOOK_SECRET: before.owner?.webhookSecret,
			ADMIN_TOKEN: before.owner?.adminToken,
		});
	});

	it("should fix a hook that drifted, its secret included, and drop duplicates", async () => {
		// Arrange
		await setup(["--repos", "cutenode/nodevu", "--yes"]);
		const [hook] = cloud.github.hooksOf("repos/cutenode/nodevu");
		if (!hook) throw new Error("no hook");
		Object.assign(hook, {
			active: false,
			events: ["push"],
			config: {
				...hook.config,
				content_type: "form",
				insecure_ssl: "1",
				secret: "someone-changed-it",
			},
		});
		cloud.github.hooksOf("repos/cutenode/nodevu").push({ ...hook, id: 999, deliveries: [] });

		// Act
		const result = await setup(["--yes", "--json"]);

		// Assert
		expect(result.code).toBe(0);
		expect(result.json<SetupResult>().hooks).toEqual([
			{
				repo: "cutenode/nodevu",
				id: hook.id,
				status: "updated",
				drift: ["active", "events", "content_type", "insecure_ssl"],
				removed: 1,
				ping: "received",
			},
		]);
		expect(cloud.github.hooksOf("repos/cutenode/nodevu").map((h) => h.id)).toEqual([hook.id]);
	});

	it("should add an org hook for owner/* and see its ping", async () => {
		// Arrange
		cloud.github.addOwner("orgs/cutenode");

		// Act
		const result = await setup(["--repos", "cutenode/*", "--yes", "--json"]);

		// Assert
		expect(result.code).toBe(0);
		expect(result.json<SetupResult>().hooks).toEqual([
			expect.objectContaining({ repo: "cutenode/*", status: "created", ping: "received" }),
		]);
		expect(cloud.github.hooksOf("orgs/cutenode")).toHaveLength(1);
	});

	it("should name admin:org_hook when an org hook is refused, and still do the rest", async () => {
		// Act
		const result = await setup(["--repos", "cutenode/nodevu,bnb/*", "--yes", "--json"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.json<SetupResult>().hooks).toEqual([
			expect.objectContaining({ repo: "cutenode/nodevu", ping: "received" }),
			{
				repo: "bnb/*",
				status: "failed",
				error: "GitHub refused access to the bnb org's webhooks",
				fix: expect.stringContaining("admin:org_hook"),
			},
		]);
	});

	it("should report a ping that never arrives", async () => {
		// Arrange
		cloud.github.deliver = false;

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--timeout", "300ms"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stdout).toContain("ping missed\n  fix: Run `rly doctor`");
	});

	it("should print the token link with the right scopes when Cloudflare isn't signed in", async () => {
		// Arrange
		cloud.cloudflare.loggedIn = false;

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(tokenCreationUrl());
		expect(result.stderr).toContain(`npx --yes wrangler@${wranglerVersion} login`);
		expect(cloud.cloudflare.deploys).toEqual([]);
	});

	it("should ask which account when wrangler sees more than one, and use the one given", async () => {
		// Arrange
		cloud.cloudflare.accounts.push({ id: "account-2", name: "work" });

		// Act
		const unsure = await setup(["--repos", "cutenode/nodevu", "--yes"]);
		const wrong = await setup(["--repos", "cutenode/nodevu", "--yes", "--account-id", "account-3"]);
		const chosen = await setup([
			"--repos",
			"cutenode/nodevu",
			"--yes",
			"--account-id",
			"account-2",
		]);

		// Assert
		expect(unsure.code).toBe(1);
		expect(unsure.stderr).toContain("account-1 (bnb's account), account-2 (work)");
		expect(unsure.stderr).toContain("--account-id");
		expect(wrong.code).toBe(1);
		expect(chosen.code).toBe(0);
		expect(cloud.cloudflare.deploys.map((deploy) => deploy.accountId)).toEqual(["account-2"]);
	});

	it("should keep the secrets it saved when a deploy fails, and reuse them next time", async () => {
		// Arrange
		cloud.cloudflare.deployError = "✘ [ERROR] Authentication error [code: 10000]";
		const failed = await setup(["--repos", "cutenode/nodevu", "--yes"]);
		const saved = await savedConfig();
		cloud.cloudflare.deployError = undefined;

		// Act
		const retried = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect(failed.code).toBe(1);
		expect(failed.stderr).toContain("Authentication error");
		expect(retried.code).toBe(0);
		expect((await savedConfig()).owner).toMatchObject({
			webhookSecret: saved.owner?.webhookSecret,
			adminToken: saved.owner?.adminToken,
		});
	});

	it("should need --yes when nobody can answer, and ask when someone can", async () => {
		// Act
		const unattended = await setup(["--repos", "cutenode/nodevu"]);
		const questions: string[] = [];
		const declined = await setup([], {
			prompt: async (question) => {
				questions.push(question);
				return question.startsWith("Repos") ? "cutenode/nodevu" : "n";
			},
		});
		const accepted = await setup([], {
			prompt: async (question) => (question.startsWith("Repos") ? "cutenode/nodevu" : "y"),
		});

		// Assert
		expect(unattended.code).toBe(2);
		expect(unattended.stderr).toContain("--yes");
		expect(questions).toEqual([
			"Repos to add webhooks to (owner/name or owner/*, comma-separated): ",
			'Deploy the hub as "rly" and add webhooks to cutenode/nodevu? [y/N] ',
		]);
		expect(declined.code).toBe(1);
		expect(accepted.code).toBe(0);
		expect(cloud.cloudflare.deploys).toHaveLength(1);
	});

	it("should refuse a repo that isn't owner/name or owner/*, and a bad Worker name", async () => {
		expect((await setup(["--repos", "nodevu", "--yes"])).code).toBe(2);
		expect((await setup(["--repos", "*", "--yes"])).code).toBe(2);
		expect((await setup(["--repos", "cutenode/nodevu", "--yes", "--name", "Not_OK"])).code).toBe(2);
		expect((await setup(["--yes"])).code).toBe(2);
	});
});

describe("rly setup guarding against mistakes", () => {
	it("should keep a repo only once its hook works", async () => {
		// Act
		const typo = await setup(["--repos", "cutenode/nodevu,cutenode/nodevuu", "--yes"]);
		const rerun = await setup(["--yes", "--json"]);

		// Assert
		expect(typo.code).toBe(1);
		expect((await savedConfig()).owner?.repos).toEqual(["cutenode/nodevu"]);
		expect(rerun.code).toBe(0);
		expect(rerun.json<SetupResult>().hooks.map((hook) => hook.repo)).toEqual(["cutenode/nodevu"]);
	});

	it("should refuse a new name or account rather than leave the hub it owns running", async () => {
		// Arrange
		cloud.cloudflare.accounts.push({ id: "account-2", name: "work" });
		await setup(["--repos", "cutenode/nodevu", "--yes", "--account-id", "account-1"]);

		// Act
		const renamed = await setup(["--yes", "--name", "rly-two"]);
		const moved = await setup(["--yes", "--account-id", "account-2"]);

		// Assert
		expect([renamed.code, moved.code]).toEqual([2, 2]);
		expect(renamed.stderr).toContain('already owns the hub "rly"');
		expect(renamed.stderr).toContain("wrangler@4.171.0 delete --name rly");
		expect(cloud.cloudflare.deploys).toHaveLength(1);
	});

	it("should warn when an org pattern already covers a repo", async () => {
		// Arrange
		cloud.github.addOwner("orgs/cutenode");

		// Act
		const result = await setup(["--repos", "cutenode/*,cutenode/nodevu", "--yes"]);

		// Assert
		expect(result.stderr).toContain("cutenode/nodevu is already covered by cutenode/*");
	});

	it("should point at the onboarding page when the account has no workers.dev subdomain", async () => {
		// Arrange
		cloud.cloudflare.deployError =
			"✘ [ERROR] You need to register a workers.dev subdomain before publishing to workers.dev";

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("https://dash.cloudflare.com/account-1/workers/onboarding");
	});
});

describe("rly setup when things are slow or broken", () => {
	it("should wait for a new hub to answer and its secrets to arrive", async () => {
		// Arrange
		cloud.cloudflare.slowStart = true;
		cloud.cloudflare.secretsLag = "late";

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--json"]);

		// Assert
		expect(result.code).toBe(0);
		expect(result.json<SetupResult>().hooks).toEqual([
			expect.objectContaining({ ping: "received" }),
		]);
	});

	it("should give up on secrets that never arrive", async () => {
		// Arrange
		cloud.cloudflare.secretsLag = "never";

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--timeout", "300ms"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("the hub's secrets haven't updated");
	});

	it("should wait for new secrets to replace a lost config's before using them", async () => {
		// Arrange
		await setup(["--repos", "cutenode/nodevu", "--yes"]);
		await rm(join(home.configDir, "config.json"));
		cloud.cloudflare.secretsLag = "late";

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--json"]);

		// Assert
		expect(result.code).toBe(0);
		expect(result.json<SetupResult>()).toMatchObject({
			token: { issued: true },
			hooks: [expect.objectContaining({ ping: "received" })],
		});
	});

	it("should say which secrets are still old when new ones never arrive", async () => {
		// Arrange
		await setup(["--repos", "cutenode/nodevu", "--yes"]);
		await rm(join(home.configDir, "config.json"));
		cloud.cloudflare.secretsLag = "never";

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--timeout", "300ms"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("the hub's secrets haven't updated");
		expect(result.stderr).toContain(
			"/health still says WEBHOOK_SECRET differs from config.json and ADMIN_TOKEN differs from config.json",
		);
	});

	it("should give up on a hub that never answers", async () => {
		// Arrange
		cloud.cloudflare.targets = ["http://127.0.0.1:9/"];

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--timeout", "300ms"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("couldn't reach http://127.0.0.1:9");
	});

	it("should say so when wrangler deploys without a URL or can't set secrets", async () => {
		// Arrange
		cloud.cloudflare.targets = ["rly.example.com/*"];
		const noUrl = await setup(["--repos", "cutenode/nodevu", "--yes"]);
		cloud.cloudflare.targets = undefined;
		cloud.cloudflare.failSecrets = true;

		// Act
		const noSecrets = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect(noUrl.code).toBe(1);
		expect(noUrl.stderr).toContain("workers.dev");
		expect(noSecrets.code).toBe(1);
		expect(noSecrets.stderr).toContain("wrangler couldn't set the hub's secrets");
		expect(noSecrets.stderr).toContain("Worker not found");
	});

	it("should treat whoami output it can't read as not signed in", async () => {
		// Arrange
		cloud.cloudflare.whoamiStdout = "{ not json }";
		const broken = await setup(["--repos", "cutenode/nodevu", "--yes"]);
		cloud.cloudflare.whoamiStdout = '{"accounts": "nope"}';

		// Act
		const wrongShape = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect([broken.code, wrongShape.code]).toEqual([1, 1]);
		expect(wrongShape.stderr).toContain("isn't signed in");
	});

	it("should need an account id when wrangler lists no accounts", async () => {
		// Arrange
		cloud.cloudflare.accounts = [];

		// Act
		const unsure = await setup(["--repos", "cutenode/nodevu", "--yes"]);
		const given = await setup(["--repos", "cutenode/nodevu", "--yes", "--account-id", "account-9"]);

		// Assert
		expect(unsure.stderr).toContain(
			"can't list accounts. It needs Account > Account Settings > Read",
		);
		expect(given.code).toBe(0);
	});

	it("should say how to get gh, and how to get repo admin rights", async () => {
		// Arrange
		cloud.github.installed = false;
		const noGh = await setup(["--repos", "cutenode/nodevu", "--yes", "--json"]);
		cloud.github.installed = true;

		// Act
		const notAdmin = await setup(["--repos", "someone/else", "--yes", "--json"]);

		// Assert
		expect(noGh.json<SetupResult>().hooks).toEqual([
			expect.objectContaining({ status: "failed", fix: expect.stringContaining("cli.github.com") }),
		]);
		expect(notAdmin.json<SetupResult>().hooks).toContainEqual(
			expect.objectContaining({
				repo: "someone/else",
				fix: expect.stringContaining("admin rights on someone/else"),
			}),
		);
	});

	it("should issue a new token when the saved one stopped working", async () => {
		// Arrange
		const first = (
			await setup(["--repos", "cutenode/nodevu", "--yes", "--json"])
		).json<SetupResult>();
		const config = await savedConfig();
		if (!config.owner) throw new Error("no owner");
		await writeConfig(
			{ config: home.configDir, state: home.stateDir },
			{ ...config, owner: { ...config.owner, token: "rly_not-the-real-one" } },
		);

		// Act
		const again = await setup(["--yes", "--json"]);

		// Assert
		expect(again.json<SetupResult>().token).toEqual({ name: first.token.name, issued: true });
		expect((await savedConfig()).owner?.token).not.toBe("rly_not-the-real-one");
	});

	it("should say when what's deployed isn't a hub", async () => {
		// Arrange
		const notHub = await startFakeHub();
		cloud.cloudflare.targets = [notHub.url];

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--timeout", "300ms"]);
		await notHub.close();

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(`no rly hub at ${notHub.url}`);
	});

	it("should issue a new token when the saved one was revoked", async () => {
		// Arrange
		const first = (
			await setup(["--repos", "cutenode/nodevu", "--yes", "--json"])
		).json<SetupResult>();
		await runCli(["tokens", "rm", first.token.name], { home, exec: cloud.exec });

		// Act
		const again = await setup(["--yes", "--json"]);

		// Assert
		expect(again.json<SetupResult>()).toMatchObject({
			token: { name: first.token.name, issued: true },
			hooks: [expect.objectContaining({ ping: "received" })],
		});
	});

	it("should say how to sign gh in again", async () => {
		// Arrange
		cloud.github.authed = false;

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--json"]);

		// Assert
		expect(result.json<SetupResult>().hooks).toEqual([
			expect.objectContaining({ status: "failed", fix: "Run `gh auth login`" }),
		]);
	});

	it("should say how to sign gh in when it has no login at all", async () => {
		// Arrange
		cloud.github.signedIn = false;

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes", "--json"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.json<SetupResult>().hooks).toEqual([
			{
				repo: "cutenode/nodevu",
				status: "failed",
				error: "gh isn't signed in to GitHub",
				fix: "Run `gh auth login`",
			},
		]);
	});

	it("should say so when wrangler writes no deploy output", async () => {
		// Arrange
		cloud.cloudflare.writeOutput = false;

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("gave no URL");
	});

	it("should not wait for a ping GitHub refused to send", async () => {
		// Arrange
		cloud.github.failPings = true;
		const started = Date.now();

		// Act
		const result = await setup(["--repos", "cutenode/nodevu", "--yes"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"cutenode/nodevu: couldn't ping: GitHub refused access to cutenode/nodevu's webhooks\n",
		);
		expect(Date.now() - started).toBeLessThan(5000);
	});
});

describe("rly setup and this machine's token", () => {
	it("should keep the saved token when only the socket to check it fails", async () => {
		// Arrange
		const dropper = await startSocketDropper(() => cloud.cloudflare.hub?.url ?? "");
		cloud.cloudflare.targets = [dropper.url];
		await setup(["--repos", "cutenode/nodevu", "--yes", "--timeout", "500ms"]);
		const saved = (await savedConfig()).owner?.token ?? "";

		// Act
		const again = await setup(["--yes", "--json", "--timeout", "500ms"]);
		await dropper.close();

		// Assert
		expect(again.json<SetupResult>().token.issued).toBe(false);
		expect(again.stderr).toContain("couldn't check this machine's token, so it's kept");
		expect((await savedConfig()).owner?.token).toBe(saved);
		await expect(
			checkConnection(
				{ hub: cloud.cloudflare.hub?.url ?? "", token: saved },
				new AbortController().signal,
				5000,
			),
		).resolves.toMatchObject({ type: "ready" });
	});

	it("should give the token new repos in place, so a running mirror can carry on", async () => {
		// Arrange
		cloud.github.addOwner("repos/cutenode/docov");
		const first = (
			await setup(["--repos", "cutenode/nodevu", "--yes", "--json"])
		).json<SetupResult>();
		const token = (await savedConfig()).owner?.token ?? "";
		const stop = new AbortController();
		const seen: string[] = [];
		const mirror = (async () => {
			for await (const item of subscribe({ hub: first.hub, token, signal: stop.signal })) {
				seen.push(item.type === "event" ? `${item.event.kind} ${item.event.repo}` : item.type);
			}
		})();
		await vi.waitFor(() => expect(seen).toContain("ready"));

		// Act
		const again = await setup(["--repos", "cutenode/docov", "--yes", "--json"]);
		await vi.waitFor(() => expect(seen).toContain("ping cutenode/docov"));
		stop.abort();

		// Assert
		// The redeploy drops the socket, as on Cloudflare. A rotated token would end it with 4001.
		await expect(mirror).resolves.toBeUndefined();
		expect(again.json<SetupResult>().token).toEqual({ name: first.token.name, issued: false });
		const listed = await runCli(["tokens", "ls", "--json"], { home, exec: cloud.exec });
		expect(listed.json<TokenInfo[]>()).toEqual([
			expect.objectContaining({ repos: ["cutenode/nodevu", "cutenode/docov"] }),
		]);
	});
});

describe("an owner who joins someone else's hub", () => {
	it("should send the admin token only to the hub it deployed", async () => {
		// Arrange
		const own = (
			await setup(["--repos", "cutenode/nodevu", "--yes", "--json"])
		).json<SetupResult>();
		const adminToken = (await savedConfig()).owner?.adminToken ?? "missing";
		const other = await startFakeHub();

		// Act
		const joined = await setup(["--connect", other.url, "--token", goodToken, "--json"]);
		const listed = await runCli(["tokens", "ls", "--json"], { home, exec: cloud.exec });
		const checked = await runCli(["doctor", "--json"], { home, exec: cloud.exec });
		const rerun = await setup(["--yes", "--json"]);
		await other.close();

		// Assert
		expect(other.requests.filter((request) => request.authorization?.includes(adminToken))).toEqual(
			[],
		);
		expect(other.requests.some((request) => request.path.startsWith("/admin"))).toBe(false);
		expect(joined.json()).toMatchObject({ hub: other.url, ownHub: own.hub });
		expect(listed.json<TokenInfo[]>().map((token) => token.name)).toEqual([own.token.name]);
		expect(rerun.json<SetupResult>()).toMatchObject({ hub: own.hub, reads: other.url });
		expect(await savedConfig()).toMatchObject({
			hub: other.url,
			token: goodToken,
			owner: { hub: own.hub },
		});
		const report = checked.json<Report>();
		expect(report.hubs).toEqual({ own: own.hub, reads: other.url });
		expect(
			report.checks.filter((check) => check.name === "deploy").map((check) => check.hub),
		).toEqual([own.hub, other.url]);
	});
});

describe("rly setup --connect", () => {
	it("should check the token gets a hello, then save the hub and token", async () => {
		// Arrange
		const owner = await makeHome();
		const made = (
			await runCli(["setup", "--repos", "cutenode/nodevu", "--yes", "--json"], {
				home: owner,
				exec: cloud.exec,
			})
		).json<SetupResult>();
		const issued = await runCli(["tokens", "add", "v10101a", "--repos", "cutenode/*", "--json"], {
			home: owner,
			exec: cloud.exec,
		});
		const { token } = issued.json<{ token: string }>();

		// Act
		const result = await setup(["--connect", `${made.hub}/`, "--token", token, "--json"]);

		// Assert
		expect(result.code).toBe(0);
		expect(result.json()).toMatchObject({
			hub: made.hub,
			hubId: expect.any(String),
			seq: expect.any(Number),
		});
		expect(await savedConfig()).toEqual({ hub: made.hub, token });
		expect((await stat(join(home.configDir, "config.json"))).mode & 0o777).toBe(0o600);
	});

	it("should save nothing when the hub refuses the token", async () => {
		// Arrange
		const made = (
			await setup(["--repos", "cutenode/nodevu", "--yes", "--json"])
		).json<SetupResult>();
		const before = await savedConfig();

		// Act
		const result = await setup(["--connect", made.hub, "--token", "rly_wrong"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("refused this token");
		expect(await savedConfig()).toEqual(before);
	});

	it("should give up on a hub that never answers", async () => {
		// Act
		const result = await setup([
			"--connect",
			"http://127.0.0.1:9",
			"--token",
			"rly_x",
			"--timeout",
			"300ms",
		]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("couldn't reach http://127.0.0.1:9");
	});

	it("should need a token", async () => {
		expect((await setup(["--connect", "https://rly.example.workers.dev"])).code).toBe(2);
	});
});

describe("hookEvents", () => {
	it("should be real GitHub events, with workflow_run and without ping", () => {
		expect(
			hookEvents.every((event) => (emitterEventNames as readonly string[]).includes(event)),
		).toBe(true);
		expect(hookEvents).toContain("workflow_run");
		expect(hookEvents).toContain("workflow_job");
		expect(hookEvents).not.toContain("ping");
	});
});

describe("tokenCreationUrl", () => {
	it("should prefill exactly Workers Scripts edit and Account Settings read", () => {
		// Act
		const url = new URL(tokenCreationUrl("abc"));

		// Assert
		expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
		expect(JSON.parse(url.searchParams.get("permissionGroupKeys") ?? "")).toEqual([
			{ key: "workers_scripts", type: "edit" },
			{ key: "account_settings", type: "read" },
		]);
		expect(url.searchParams.get("accountId")).toBe("abc");
	});
});

describe("machineTokenName", () => {
	it("should turn a host name into a token name the hub accepts", () => {
		expect(machineTokenName("Tierneys-MacBook.local")).toBe("tierneys-macbook");
		expect(machineTokenName("--odd host!")).toBe("odd-host-");
		expect(machineTokenName("___")).toBe("machine");
	});
});

/** Passes plain requests on to the hub and drops every WebSocket, like a network that cuts sockets. */
async function startSocketDropper(
	target: () => string,
): Promise<{ url: string; close(): Promise<void> }> {
	const server = createServer((request, response) => {
		void (async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			const body = Buffer.concat(chunks);
			const headers = new Headers();
			const names = ["authorization", "content-type", "x-github-event", "x-github-delivery"];
			for (const name of [...names, "x-hub-signature-256"]) {
				const value = request.headers[name];
				if (typeof value === "string") headers.set(name, value);
			}
			const forwarded = await fetch(target() + (request.url ?? "/"), {
				method: request.method ?? "GET",
				headers,
				...(body.length > 0 && { body }),
			});
			response.writeHead(forwarded.status, {
				"content-type": forwarded.headers.get("content-type") ?? "text/plain",
			});
			response.end(Buffer.from(await forwarded.arrayBuffer()));
		})();
	});
	server.on("upgrade", (_request, socket: Duplex) => socket.destroy());
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}
