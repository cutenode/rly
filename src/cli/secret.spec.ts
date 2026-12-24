import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeHome, runCli, type CliHome } from "../../test/cli.ts";
import { fakeCloud, type FakeCloud } from "../../test/fake-cloud.ts";
import type { IssuedToken, SecretInfo } from "../events/protocol.ts";
import { exec as realExec, type Exec } from "./proc.ts";
import type { SetupResult } from "./setup.ts";

let cloud: FakeCloud;
let owner: CliHome;
let hub: string;
// gh and wrangler are fakes. age is the real one, so encryption is what users get. Test
// homes carry no PATH, so it gets this process's.
const exec: Exec = (program, args, options) =>
	program === "age"
		? realExec(program, args, { ...options, env: { ...options.env, PATH: process.env.PATH } })
		: cloud.exec(program, args, options);

/** A throwaway SSH key in the home's ~/.ssh. Returns its private key's path and public key. */
async function sshKey(home: CliHome, file = "id_ed25519"): Promise<{ path: string; pub: string }> {
	const ssh = join(home.env.HOME as string, ".ssh");
	await mkdir(ssh, { recursive: true });
	const path = join(ssh, file);
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "rly-test", "-f", path]);
	return { path, pub: (await readFile(`${path}.pub`, "utf8")).trim() };
}

/** A client of the hub with its own home, holding a token named `user`. */
async function client(user: string): Promise<CliHome & { pub: string }> {
	const home = await makeHome();
	const issued = await runCli(["tokens", "add", user, "--repos", "*", "--json"], {
		home: owner,
		exec,
	});
	home.env.RLY_HUB = hub;
	home.env.RLY_TOKEN = issued.json<IssuedToken>().token;
	return { ...home, pub: (await sshKey(home)).pub };
}

const secret = (args: string[], home: CliHome, stdin?: string) =>
	runCli(["secret", ...args], { home, exec, ...(stdin !== undefined && { stdin }) });

// One hub for the file: deploying it is the slow part. Each test uses its own user names.
beforeAll(async () => {
	cloud = fakeCloud();
	cloud.github.addOwner("repos/cutenode/nodevu");
	owner = await makeHome();
	const made = await runCli(["setup", "--repos", "cutenode/nodevu", "--yes", "--json"], {
		home: owner,
		exec,
	});
	hub = made.json<SetupResult>().hub;
});

afterAll(async () => {
	await cloud.dispose();
});

describe("rly secret grant, then get", () => {
	it("should round-trip a secret that only the user's SSH key opens", async () => {
		// Arrange
		const bob = await client("bob");
		const eve = await client("eve");
		cloud.github.keys.set("bob", [
			{ id: 1, key: bob.pub },
			{ id: 2, key: "ecdsa-sha2-nistp256 AAAAE2VjZHNh age can't use this" },
		]);

		// Act
		const granted = await secret(["grant", "bob", "sccache", "--json"], owner, "s3cret-value\n");
		const got = await secret(["get", "sccache"], bob);
		const stolen = await secret(["get", "sccache"], eve);

		// Assert
		expect(granted.code).toBe(0);
		expect(granted.stdout).toBe("");
		expect(granted.stderr).not.toContain("s3cret");
		expect(JSON.parse(granted.stderr)).toMatchObject({ user: "bob", name: "sccache", keys: [1] });
		expect(got.code).toBe(0);
		expect(got.stdout).toBe("s3cret-value");
		expect(stolen.code).toBe(1);
		expect(stolen.stderr).toContain('no secret "sccache" for eve');
	});

	it("should keep a key that isn't a recipient from opening it, even with the ciphertext", async () => {
		// Arrange
		const amy = await client("amy");
		cloud.github.keys.set("amy", [{ id: 3, key: amy.pub }]);
		await secret(["grant", "amy", "npm"], owner, "npm-token");
		const other = await sshKey(amy, "id_other");

		// Act
		const result = await secret(["get", "npm", "--identity", other.path, "--json"], amy);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(`${other.path} can't open this secret`);
		expect(result.stdout).toBe("");
	});

	it("should say when a grant replaces one and the user's keys changed", async () => {
		// Arrange
		const cam = await client("cam");
		cloud.github.keys.set("cam", [{ id: 4, key: cam.pub }]);
		await secret(["grant", "cam", "sccache"], owner, "first");
		const added = await sshKey(cam, "id_new");
		cloud.github.keys.set("cam", [
			{ id: 4, key: cam.pub },
			{ id: 5, key: added.pub },
		]);

		// Act
		const regrant = await secret(["grant", "cam", "sccache"], owner, "second");
		const withNew = await secret(["get", "sccache", "--identity", added.path], cam);

		// Assert
		expect(regrant.stderr).toBe(
			"replaced sccache for cam, encrypted to 2 SSH keys, and their keys changed since the last grant. They read it with `rly secret get sccache`\n",
		);
		expect(withNew.stdout).toBe("second");
	});
});

describe("rly secret grant", () => {
	it("should refuse a terminal, empty stdin and bad names before calling the hub", async () => {
		// Act
		const tty = await secret(["grant", "bob", "sccache"], owner);
		const empty = await secret(["grant", "bob", "sccache"], owner, "\n");
		const badUser = await secret(["grant", "bad user", "sccache"], owner, "x");
		const badName = await secret(["get", "bad/name"], owner);

		// Assert
		expect([tty.code, empty.code, badUser.code, badName.code]).toEqual([2, 2, 2, 2]);
		expect(tty.stderr).toContain("rly: pipe the secret in\n");
		expect(empty.stderr).toContain("rly: stdin was empty\n");
		expect(badUser.stderr).toContain('"bad user" can\'t be a user or secret name');
		expect(badName.stderr).toContain('"bad/name" can\'t be a user or secret name');
	});

	it("should refuse a user with no usable key, an unknown user, and one with no token", async () => {
		// Arrange
		cloud.github.keys.set("dee", [{ id: 6, key: "sk-ssh-ed25519@openssh.com AAAA security key" }]);
		cloud.github.keys.set("tokenless", [{ id: 7, key: (await sshKey(await makeHome())).pub }]);

		// Act
		const keyless = await secret(["grant", "dee", "x"], owner, "x");
		const unknown = await secret(["grant", "nobody-here", "x"], owner, "x");
		const tokenless = await secret(["grant", "tokenless", "x"], owner, "x");

		// Assert
		expect(keyless.stderr).toContain("dee has no SSH key on GitHub that age can encrypt to");
		expect(unknown.stderr).toContain("couldn't read nobody-here's SSH keys from GitHub");
		expect(tokenless.stderr).toContain('rly: no token "tokenless"');
		expect(tokenless.stderr).toContain("rly tokens add tokenless");
	});

	it("should pass on age's error for a key it can't parse", async () => {
		// Arrange
		await client("jo");
		cloud.github.keys.set("jo", [{ id: 12, key: "ssh-ed25519 not-a-key" }]);

		// Act
		const result = await secret(["grant", "jo", "x"], owner, "x");

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("rly: age couldn't encrypt the secret\nwhy: age: error:");
	});

	it("should say how to install age when it's missing", async () => {
		// Arrange
		cloud.github.keys.set("bob", [{ id: 1, key: (await sshKey(await makeHome())).pub }]);

		// Act
		const result = await runCli(["secret", "grant", "bob", "x"], {
			home: owner,
			exec: cloud.exec,
			stdin: "x",
		});

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("rly: age isn't installed\n");
		expect(result.stderr).toContain("brew install age");
	});

	it("should only run on the machine that owns the hub", async () => {
		// Act
		const result = await secret(["grant", "bob", "x"], await makeHome(), "x");

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("this machine doesn't own a hub");
	});
});

describe("rly secret get", () => {
	it("should pass on age's error when the ciphertext is damaged", async () => {
		// Arrange
		const ida = await client("ida");
		const { owner: config } = JSON.parse(
			await readFile(join(owner.configDir, "config.json"), "utf8"),
		) as { owner: { adminToken: string } };
		await fetch(`${hub}/admin/secrets/ida/broken`, {
			method: "PUT",
			headers: { Authorization: `Bearer ${config.adminToken}` },
			body: JSON.stringify({
				ciphertext: "-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n",
				keys: [11],
			}),
		});

		// Act
		const result = await secret(["get", "broken"], ida);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("rly: age couldn't decrypt the secret\nwhy: age: error:");
	});

	it("should say when there's no SSH key to decrypt with", async () => {
		// Arrange
		const home = await makeHome();
		home.env.RLY_HUB = hub;
		home.env.RLY_TOKEN = "rly_unused";

		// Act
		const result = await secret(["get", "sccache"], home);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(`no SSH key in ${join(home.env.HOME as string, ".ssh")}`);
	});

	it("should send a refused token to its owner", async () => {
		// Arrange
		const home = await makeHome();
		await sshKey(home, "id_rsa");
		home.env.RLY_HUB = hub;
		home.env.RLY_TOKEN = "rly_wrong";

		// Act
		const result = await secret(["get", "sccache"], home);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("rly: the hub refused this token\n");
	});
});

describe("rly secret list and revoke", () => {
	it("should list every grant for the owner and only your own for a client", async () => {
		// Arrange
		const fay = await client("fay");
		const gus = await client("gus");
		cloud.github.keys.set("fay", [{ id: 8, key: fay.pub }]);
		cloud.github.keys.set("gus", [{ id: 9, key: gus.pub }]);
		await secret(["grant", "fay", "sccache"], owner, "f");
		await secret(["grant", "gus", "sccache"], owner, "g");
		await secret(["get", "sccache"], fay);

		// Act
		const all = (await secret(["list", "--json"], owner)).json<SecretInfo[]>();
		const mine = await secret(["list"], fay);

		// Assert
		expect(all.map(({ user, name }) => `${user}/${name}`)).toEqual(
			expect.arrayContaining(["fay/sccache", "gus/sccache"]),
		);
		expect(mine.stdout).toMatch(/^fay\tsccache\tgranted \S+\tfetched \S+\n$/);
		expect((await secret(["list"], gus)).stdout).toMatch(/\tnever fetched\n$/);
	});

	it("should delete the ciphertext and say it doesn't rotate the value", async () => {
		// Arrange
		const hal = await client("hal");
		cloud.github.keys.set("hal", [{ id: 10, key: hal.pub }]);
		await secret(["grant", "hal", "sccache"], owner, "h");

		// Act
		const revoked = await secret(["revoke", "hal", "sccache"], owner);
		const after = await secret(["get", "sccache"], hal);
		const again = await secret(["revoke", "hal", "sccache"], owner);

		// Assert
		expect(revoked.code).toBe(0);
		expect(revoked.stderr).toBe(
			"deleted sccache for hal. They may still have the value: rotate it where it was issued\n",
		);
		expect(after.stderr).toContain('no secret "sccache" for hal');
		expect(again.code).toBe(1);
	});

	it("should refuse the owner when config.json's admin token is wrong", async () => {
		// Arrange
		const config = join(owner.configDir, "config.json");
		const saved = await readFile(config, "utf8");
		const parsed = JSON.parse(saved) as { owner: { adminToken: string } };
		parsed.owner.adminToken = "wrong";
		await writeFile(config, JSON.stringify(parsed));

		// Act
		const result = await secret(["list"], owner).finally(() => writeFile(config, saved));

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("rly: wrong or missing admin token\n");
		expect(result.stderr).toContain("Run `rly setup --yes`");
	});
});
