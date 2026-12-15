import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeHome, runCli, type CliHome } from "../../test/cli.ts";
import { fakeCloud, type FakeCloud } from "../../test/fake-cloud.ts";
import { startFakeHub } from "../../test/fake-hub.ts";
import { readConfig, writeConfig, type Dirs } from "./config.ts";
import type { Report } from "./doctor.ts";
import type { SetupResult } from "./setup.ts";
import { hashToken, lockMirror, writeMirrorState } from "./state.ts";

let cloud: FakeCloud;
let home: CliHome;
let dirs: Dirs;
let hub: string;

beforeEach(async () => {
	cloud = fakeCloud();
	cloud.github.addOwner("repos/cutenode/nodevu");
	home = await makeHome();
	dirs = { config: home.configDir, state: home.stateDir };
	const made = await runCli(["setup", "--repos", "cutenode/nodevu", "--yes", "--json"], {
		home,
		exec: cloud.exec,
	});
	hub = made.json<SetupResult>().hub;
});

afterEach(async () => {
	await cloud.dispose();
});

const doctor = async (args: string[] = [], on = home) => {
	const result = await runCli(["doctor", "--json", ...args], { home: on, exec: cloud.exec });
	return { code: result.code, report: result.json<Report>() };
};

const statuses = (report: Report) =>
	report.checks.map(
		(check) => `${check.status} ${check.name}${check.repo ? ` ${check.repo}` : ""}`,
	);

describe("rly doctor on the owner's machine", () => {
	it("should pass every check after setup, warning only that no mirror runs", async () => {
		// Act
		const { code, report } = await doctor();

		// Assert
		expect(code).toBe(0);
		expect(report.ok).toBe(true);
		expect(statuses(report)).toEqual([
			"ok cloudflare",
			"ok deploy",
			"ok secrets",
			"ok hook cutenode/nodevu",
			"ok delivery cutenode/nodevu",
			"ok token",
			"warn mirror",
		]);
		expect(report.checks.find((check) => check.name === "mirror")?.fix).toBe(
			"Run `rly mirror` and leave it running",
		);
	});

	it("should see a running mirror", async () => {
		// Arrange
		const config = await readConfig(dirs);
		const unlock = await lockMirror(dirs, () => undefined);
		await writeMirrorState(dirs, {
			hub,
			tokenHash: hashToken(config.token ?? ""),
			dir: home.stateDir,
			seq: 3,
		});

		// Act
		const { report } = await doctor();
		await unlock();

		// Assert
		expect(report.checks.at(-1)).toEqual({
			name: "mirror",
			status: "ok",
			detail: "running, at #3",
			hub,
		});
	});

	it("should see a running mirror that has no events yet", async () => {
		// Arrange
		const config = await readConfig(dirs);
		const unlock = await lockMirror(dirs, () => undefined);
		await writeMirrorState(dirs, {
			hub,
			tokenHash: hashToken(config.token ?? ""),
			dir: home.stateDir,
		});

		// Act
		const { report } = await doctor();
		await unlock();

		// Assert
		expect(report.checks.at(-1)).toEqual({
			name: "mirror",
			status: "ok",
			detail: "running, no events yet",
			hub,
		});
	});

	it("should name a fix for each thing that broke", async () => {
		// Arrange
		cloud.cloudflare.loggedIn = false;
		await cloud.cloudflare.hub?.setSecrets({});
		const [hook] = cloud.github.hooksOf("repos/cutenode/nodevu");
		if (!hook) throw new Error("no hook");
		hook.active = false;
		hook.config.secret = "drifted";
		await cloud.github.sendPing("repos/cutenode/nodevu", hook);

		// Act
		const { code, report } = await doctor();

		// Assert
		expect(code).toBe(1);
		expect(report.ok).toBe(false);
		expect(report.checks).toEqual([
			{
				name: "cloudflare",
				status: "fail",
				detail: "wrangler isn't signed in",
				fix: expect.stringContaining("CLOUDFLARE_API_TOKEN"),
			},
			expect.objectContaining({ name: "deploy", status: "ok" }),
			{
				name: "secrets",
				status: "fail",
				detail: "WEBHOOK_SECRET isn't set and ADMIN_TOKEN isn't set",
				fix: "Run `rly setup --yes`",
				hub,
			},
			{
				name: "hook",
				repo: "cutenode/nodevu",
				status: "fail",
				detail: `${hook.id} has changed settings: active`,
				fix: "Run `rly setup --repos cutenode/nodevu --yes`",
				hub,
			},
			{
				name: "delivery",
				repo: "cutenode/nodevu",
				status: "fail",
				detail: expect.stringMatching(/^503 for ping at /),
				fix: "Run `rly setup --yes`",
				hub,
			},
			expect.objectContaining({ name: "token", status: "ok" }),
			expect.objectContaining({ name: "mirror", status: "warn" }),
		]);
	});

	it("should say when a hook is gone, or GitHub can't reach the hub", async () => {
		// Arrange
		await runCli(["setup", "--repos", "cutenode/rly", "--yes"], { home, exec: cloud.exec });
		cloud.github.addOwner("repos/cutenode/rly");
		const config = await readConfig(dirs);
		await writeConfig(dirs, {
			...config,
			owner: {
				...(config.owner ?? { workerName: "rly", webhookSecret: "", adminToken: "", repos: [] }),
				repos: ["cutenode/nodevu", "cutenode/rly", "bnb/*"],
			},
		});
		const [hook] = cloud.github.hooksOf("repos/cutenode/nodevu");
		if (!hook) throw new Error("no hook");
		cloud.github.deliver = false;
		await cloud.github.sendPing("repos/cutenode/nodevu", hook);

		// Act
		const { report } = await doctor();

		// Assert
		const forRepos = report.checks.filter((check) => check.repo !== undefined);
		expect(forRepos).toEqual([
			{ name: "hook", repo: "cutenode/nodevu", status: "ok", detail: `${hook.id}`, hub },
			{
				name: "delivery",
				repo: "cutenode/nodevu",
				status: "fail",
				detail: expect.stringMatching(/^no response for ping/),
				fix: `If the deploy check failed, fix that first. Then run \`gh api --method POST repos/cutenode/nodevu/hooks/${hook.id}/pings\``,
				hub,
			},
			{
				name: "hook",
				repo: "cutenode/rly",
				status: "fail",
				detail: `no webhook points at ${hub}/webhook`,
				fix: "Run `rly setup --repos cutenode/rly --yes`",
				hub,
			},
			expect.objectContaining({
				name: "hook",
				repo: "bnb/*",
				status: "fail",
				fix: expect.stringContaining("admin:org_hook"),
			}),
		]);
	});

	it("should say how to sign gh in when it has no login at all", async () => {
		// Arrange
		cloud.github.signedIn = false;

		// Act
		const { report } = await doctor();

		// Assert
		expect(report.checks).toContainEqual({
			name: "hook",
			repo: "cutenode/nodevu",
			status: "fail",
			detail: "gh isn't signed in to GitHub",
			fix: "Run `gh auth login`",
			hub,
		});
	});

	it("should suggest a ping for a hook with no deliveries yet", async () => {
		// Arrange
		const [hook] = cloud.github.hooksOf("repos/cutenode/nodevu");
		if (!hook) throw new Error("no hook");
		hook.deliveries = [];

		// Act
		const { report } = await doctor();

		// Assert
		expect(report.checks).toContainEqual({
			name: "delivery",
			repo: "cutenode/nodevu",
			status: "warn",
			detail: "no deliveries yet",
			hub,
			fix: `Run \`gh api --method POST repos/cutenode/nodevu/hooks/${hook.id}/pings\``,
		});
		expect(report.ok).toBe(true);
	});

	it("should say when the hub holds other secrets than config.json", async () => {
		// Arrange
		const config = await readConfig(dirs);
		if (!config.owner) throw new Error("no owner");
		await writeConfig(dirs, { ...config, owner: { ...config.owner, webhookSecret: "another" } });

		// Act
		const { report } = await doctor();

		// Assert
		expect(report.checks).toContainEqual({
			name: "secrets",
			status: "fail",
			detail: "WEBHOOK_SECRET differs from config.json",
			fix: "Run `rly setup --yes`",
			hub,
		});
	});

	it("should say how to redeploy a hub that's gone", async () => {
		// Arrange
		await cloud.cloudflare.hub?.dispose();
		cloud.cloudflare.hub = undefined;

		// Act
		const { report } = await doctor(["--timeout", "300ms"]);

		// Assert
		expect(statuses(report)).toEqual(
			expect.arrayContaining(["ok cloudflare", "fail deploy", "fail token"]),
		);
		expect(report.checks[1]).toMatchObject({
			detail: `couldn't reach ${hub}`,
			fix: "Run `rly setup --yes`",
		});
	});
});

describe("rly doctor on a machine that joined a hub", () => {
	it("should check only the hub, the token and the mirror", async () => {
		// Arrange
		const { token } = (
			await runCli(["tokens", "add", "joined", "--repos", "*", "--json"], {
				home,
				exec: cloud.exec,
			})
		).json<{ token: string }>();
		const joined = await makeHome();
		await runCli(["setup", "--connect", hub, "--token", token], { home: joined, exec: cloud.exec });

		// Act
		const { code, report } = await doctor([], joined);

		// Assert
		expect(code).toBe(0);
		expect(statuses(report)).toEqual(["ok deploy", "ok secrets", "ok token", "warn mirror"]);
	});

	it("should send a joined machine to the owner for hub trouble", async () => {
		// Arrange
		const other = await startFakeHub();
		const joined = await makeHome();
		await writeConfig(
			{ config: joined.configDir, state: joined.stateDir },
			{ hub: other.url, token: "rly_x" },
		);

		// Act
		const { report } = await doctor([], joined);
		await other.close();

		// Assert
		expect(report.checks[0]).toEqual({
			name: "deploy",
			status: "fail",
			detail: `no rly hub at ${other.url}`,
			fix: "Check the hub URL, or ask the hub's owner to run `rly setup --yes`",
			hub: other.url,
		});
		expect(report.checks[1]).toMatchObject({
			name: "token",
			status: "fail",
			detail: "the hub refused this token",
		});
	});

	it("should say how to join when there's no config at all", async () => {
		// Act
		const { code, report } = await doctor([], await makeHome());

		// Assert
		expect(code).toBe(1);
		expect(report.checks).toEqual([
			{
				name: "config",
				status: "fail",
				detail: "no hub configured",
				fix: "Run `rly setup`, or `RLY_TOKEN=<token> rly setup --connect <hub url>` to join a hub",
			},
		]);
	});
});

describe("rly doctor's text", () => {
	it("should print one line per check, with its fix under it", async () => {
		// Arrange
		cloud.cloudflare.loggedIn = false;

		// Act
		const result = await runCli(["doctor"], { home, exec: cloud.exec });

		// Assert
		expect(result.stdout).toContain(
			"fail  cloudflare: wrangler isn't signed in\n      fix: Run `npx --yes wrangler@",
		);
		expect(result.stdout).toMatch(/^ok {4}webhook cutenode\/nodevu: \d+$/m);
	});
});

describe("a refused token on the hub owner's machine", () => {
	const refused = { RLY_TOKEN: "rly_refused" };

	it("should have doctor point at setup, which replaces it, not at the hub's owner", async () => {
		// Act
		const result = await runCli(["doctor", "--json"], { home, exec: cloud.exec, env: refused });

		// Assert
		expect(result.json<Report>().checks).toContainEqual({
			name: "token",
			status: "fail",
			detail: "the hub refused this token",
			fix: "Run `rly setup --yes`",
			hub,
		});
	});

	it("should have every other command point at setup too", async () => {
		// Act
		const result = await runCli(["wait", "--timeout", "5s"], {
			home,
			exec: cloud.exec,
			env: refused,
		});

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toBe("rly: the hub refused this token\nfix: Run `rly setup --yes`\n");
	});

	it("should still report the refused token when joining from a broken config.json", async () => {
		// Arrange
		const broken = await makeHome();
		await mkdir(broken.configDir, { recursive: true });
		await writeFile(join(broken.configDir, "config.json"), "{ not json");

		// Act
		const result = await runCli(["setup", "--connect", hub], {
			home: broken,
			exec: cloud.exec,
			env: refused,
		});

		// Assert
		expect(result.stderr).toBe(
			`rly: the hub refused this token\nfix: Ask the hub's owner for a new token, then run \`RLY_TOKEN=<token> rly setup --connect ${hub}\`\n`,
		);
	});
});
