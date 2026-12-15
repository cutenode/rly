import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeHome, runCli, type CliHome } from "../../test/cli.ts";
import { fakeCloud, type FakeCloud } from "../../test/fake-cloud.ts";
import type { IssuedToken, TokenInfo } from "../events/protocol.ts";
import { startFakeHub } from "../../test/fake-hub.ts";
import { checkConnection } from "./client.ts";
import { writeConfig } from "./config.ts";
import type { SetupResult } from "./setup.ts";

let cloud: FakeCloud;
let owner: CliHome;
let hub: string;

// One hub for the file: deploying it is the slow part, and each test uses its own token names.
beforeAll(async () => {
	cloud = fakeCloud();
	cloud.github.addOwner("repos/cutenode/nodevu");
	owner = await makeHome();
	const made = await runCli(["setup", "--repos", "cutenode/nodevu", "--yes", "--json"], {
		home: owner,
		exec: cloud.exec,
	});
	hub = made.json<SetupResult>().hub;
});

afterAll(async () => {
	await cloud.dispose();
});

const tokens = (args: string[], home = owner) =>
	runCli(["tokens", ...args], { home, exec: cloud.exec });
const works = (token: string) =>
	checkConnection({ hub, token }, new AbortController().signal, 5000).then(
		() => true,
		() => false,
	);

describe("rly tokens add", () => {
	it("should print a working token once, on stdout alone", async () => {
		// Act
		const result = await tokens(["add", "v10101a", "--repos", "cutenode/*,bnb/rly"]);

		// Assert
		expect(result.code).toBe(0);
		const token = result.stdout.trim();
		expect(token).toMatch(/^rly_[\da-f]{64}$/);
		expect(result.stderr).toContain("shown once");
		expect(result.stderr).toContain(`RLY_TOKEN=<token> npx @cutenode/rly setup --connect ${hub}`);
		expect(result.stderr).not.toContain(token);
		expect(await works(token)).toBe(true);
	});

	it("should replace the token of a name that exists, so the old one stops working", async () => {
		// Arrange
		const old = (await tokens(["add", "laptop", "--repos", "*", "--json"])).json<IssuedToken>();

		// Act
		const result = await tokens(["add", "laptop", "--repos", "cutenode/*", "--json"]);

		// Assert
		expect(result.json()).toEqual({
			name: "laptop",
			repos: ["cutenode/*"],
			token: expect.stringMatching(/^rly_/),
		});
		expect(result.stderr).toContain('"replaced":true');
		expect(await works(old.token)).toBe(false);
	});

	it("should refuse a bad name or repo pattern before calling the hub", async () => {
		expect((await tokens(["add", "bad name!", "--repos", "*"])).code).toBe(2);
		expect((await tokens(["rm", "bad name!"])).code).toBe(2);
		expect((await tokens(["add", "ok", "--repos", "nodevu"])).code).toBe(2);
		expect((await tokens(["add", "ok"])).code).toBe(2);
	});

	it("should name the repo it refuses, and say when --repos is empty", async () => {
		// Act
		const bad = await tokens(["add", "ok", "--repos", "cutenode/nodevu,nodevu"]);
		const empty = await tokens(["add", "ok", "--repos", ","]);

		// Assert
		expect([bad.code, empty.code]).toEqual([2, 2]);
		expect(bad.stderr).toContain('rly: "nodevu" isn\'t a repo or an org\n');
		expect(empty.stderr).toContain("rly: --repos is empty\n");
	});
});

describe("rly tokens rm", () => {
	it("should revoke a token", async () => {
		// Arrange
		const { token } = (await tokens(["add", "gone", "--repos", "*", "--json"])).json<IssuedToken>();

		// Act
		const result = await tokens(["rm", "gone"]);

		// Assert
		expect(result.code).toBe(0);
		expect(await works(token)).toBe(false);
	});

	it("should say when there's no such token", async () => {
		// Act
		const result = await tokens(["rm", "never-made"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toBe(
			'rly: no token "never-made"\nfix: Run `rly tokens ls` to see the names\n',
		);
	});
});

describe("rly tokens ls", () => {
	it("should list names, repos and last use, never token values", async () => {
		// Arrange
		await tokens(["add", "listed", "--repos", "cutenode/nodevu"]);

		// Act
		const json = await tokens(["ls", "--json"]);
		const text = await tokens(["ls"]);

		// Assert
		const listed = json.json<TokenInfo[]>();
		expect(listed).toContainEqual({
			name: "listed",
			repos: ["cutenode/nodevu"],
			createdAt: expect.any(String),
		});
		expect(listed.every((token) => !("token" in token))).toBe(true);
		expect(text.stdout).toContain("listed\tcutenode/nodevu\tnever used\n");
	});
});

describe("on a machine that doesn't own the hub", () => {
	it("should point at rly setup", async () => {
		// Arrange
		const joined = await makeHome();

		// Act
		const result = await tokens(["ls"], joined);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("doesn't own a hub");
		expect(result.stderr).toContain("rly setup");
	});
});

describe("when the hub isn't there", () => {
	it("should say it couldn't reach it, or that it isn't a hub", async () => {
		// Arrange
		const down = await makeHome();
		const notHub = await makeHome();
		const other = await startFakeHub();
		const ownerBlock = { workerName: "rly", webhookSecret: "x", adminToken: "y", repos: [] };
		await writeConfig(
			{ config: down.configDir, state: down.stateDir },
			{ owner: { ...ownerBlock, hub: "http://127.0.0.1:9" } },
		);
		await writeConfig(
			{ config: notHub.configDir, state: notHub.stateDir },
			{ owner: { ...ownerBlock, hub: other.url } },
		);

		// Act
		const unreachable = await tokens(["ls"], down);
		const wrong = await tokens(["ls"], notHub);
		await other.close();

		// Assert
		expect(unreachable.stderr).toContain("couldn't reach http://127.0.0.1:9");
		expect(wrong.stderr).toContain("the hub answered 404");
	});
});

describe("with an admin token the hub doesn't know", () => {
	it("should say how to set it again", async () => {
		// Arrange
		const stale = await makeHome();
		await writeConfig(
			{ config: stale.configDir, state: stale.stateDir },
			{ owner: { hub, workerName: "rly", webhookSecret: "x", adminToken: "wrong", repos: [] } },
		);

		// Act
		const result = await tokens(["ls"], stale);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"why: The admin token in config.json doesn't match the hub's\nfix: Run `rly setup --yes`\n",
		);
	});
});
