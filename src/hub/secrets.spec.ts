import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { adminToken, hubFetch, issueToken } from "../../test/hub.ts";
import { paths, secretFetchLimit, type GrantResult, type SecretInfo } from "../events/protocol.ts";

afterEach(async () => {
	await reset();
});

const ciphertext = "-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n";
const admin = { Authorization: `Bearer ${adminToken}` };

function grant(user: string, name: string, body: unknown = { ciphertext, keys: [2, 1] }) {
	return hubFetch(`${paths.grants}/${user}/${name}`, {
		method: "PUT",
		headers: admin,
		body: JSON.stringify(body),
	});
}

const own = (token: string, name?: string) =>
	hubFetch(name === undefined ? paths.secrets : `${paths.secrets}/${name}`, {
		headers: { Authorization: `Bearer ${token}` },
	});

describe("PUT /admin/secrets/<user>/<name>", () => {
	it("should store the ciphertext for the token named like the user, and only it", async () => {
		// Arrange
		const bob = await issueToken("bob", ["*"]);
		const eve = await issueToken("eve", ["*"]);

		// Act
		const granted = await grant("bob", "sccache");
		const fetched = await own(bob, "sccache");
		const stolen = await own(eve, "sccache");

		// Assert
		expect(granted.status).toBe(200);
		expect(await granted.json()).toMatchObject({
			user: "bob",
			name: "sccache",
			keys: [1, 2],
			replaced: false,
			keysChanged: false,
		});
		expect(await fetched.json()).toEqual({ name: "sccache", ciphertext });
		expect(stolen.status).toBe(404);
		expect(await (await own(eve)).json()).toEqual([]);
	});

	it("should say when a grant replaces one, and whether the user's keys changed", async () => {
		// Arrange
		await issueToken("bob", ["*"]);
		await grant("bob", "sccache");

		// Act
		const same = await (await grant("bob", "sccache")).json<GrantResult>();
		const changed = await (
			await grant("bob", "sccache", { ciphertext, keys: [3] })
		).json<GrantResult>();

		// Assert
		expect(same).toMatchObject({ replaced: true, keysChanged: false });
		expect(changed).toMatchObject({ replaced: true, keysChanged: true, keys: [3] });
	});

	it("should refuse a user with no token, since they couldn't fetch it", async () => {
		// Act
		const response = await grant("bob", "sccache");

		// Assert
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			error: 'no token "bob"',
			fix: expect.stringContaining("rly tokens add bob"),
		});
	});

	it("should refuse plaintext, no keys, bad names and the wrong admin token", async () => {
		// Arrange
		await issueToken("bob", ["*"]);

		// Act
		const plain = await grant("bob", "sccache", { ciphertext: "hunter2", keys: [1] });
		const keyless = await grant("bob", "sccache", { ciphertext, keys: [] });
		const notJson = await hubFetch(`${paths.grants}/bob/sccache`, {
			method: "PUT",
			headers: admin,
			body: "{",
		});
		const badName = await grant("bob", "bad%20name");
		const wrongAdmin = await hubFetch(`${paths.grants}/bob/sccache`, {
			method: "PUT",
			headers: { Authorization: "Bearer nope" },
			body: JSON.stringify({ ciphertext, keys: [1] }),
		});
		const patch = await hubFetch(`${paths.grants}/bob/sccache`, {
			method: "PATCH",
			headers: admin,
		});
		const postList = await hubFetch(paths.grants, { method: "POST", headers: admin });

		// Assert
		expect([plain.status, keyless.status, notJson.status, badName.status]).toEqual([
			400, 400, 400, 400,
		]);
		expect(wrongAdmin.status).toBe(401);
		expect([patch.status, postList.status]).toEqual([405, 405]);
		expect(await (await own(await issueToken("bob", ["*"]))).json()).toEqual([]);
	});
});

describe("GET /admin/secrets", () => {
	it("should list every grant with when it was last fetched, never the ciphertext", async () => {
		// Arrange
		const bob = await issueToken("bob", ["*"]);
		await issueToken("amy", ["*"]);
		await grant("bob", "sccache");
		await grant("amy", "npm");
		await own(bob, "sccache");

		// Act
		const listed = await (await hubFetch(paths.grants, { headers: admin })).json<SecretInfo[]>();

		// Assert
		expect(listed.map(({ user, name }) => `${user}/${name}`)).toEqual(["amy/npm", "bob/sccache"]);
		expect(listed[0]?.fetchedAt).toBeUndefined();
		expect(listed[1]?.fetchedAt).toEqual(expect.any(String));
		expect(JSON.stringify(listed)).not.toContain("BEGIN AGE");
	});
});

describe("DELETE /admin/secrets/<user>/<name>", () => {
	it("should delete the ciphertext, then say there's nothing left to delete", async () => {
		// Arrange
		const bob = await issueToken("bob", ["*"]);
		await grant("bob", "sccache");

		// Act
		const revoked = await hubFetch(`${paths.grants}/bob/sccache`, {
			method: "DELETE",
			headers: admin,
		});
		const again = await hubFetch(`${paths.grants}/bob/sccache`, {
			method: "DELETE",
			headers: admin,
		});

		// Assert
		expect(revoked.status).toBe(204);
		expect(again.status).toBe(404);
		expect((await own(bob, "sccache")).status).toBe(404);
	});
});

describe("GET /secrets", () => {
	it("should refuse a missing or unknown token", async () => {
		expect((await hubFetch(paths.secrets)).status).toBe(401);
		expect((await own("rly_nope", "sccache")).status).toBe(401);
	});

	it("should hold each token to its fetch limit, counting misses too", async () => {
		// Arrange
		const bob = await issueToken("bob", ["*"]);
		const amy = await issueToken("amy", ["*"]);
		await grant("bob", "sccache");
		for (let i = 0; i < secretFetchLimit.count - 1; i += 1) await own(bob, "missing");

		// Act
		const last = await own(bob, "sccache");
		const over = await own(bob, "sccache");
		const other = await own(amy);

		// Assert
		expect(last.status).toBe(200);
		expect(over.status).toBe(429);
		const wait = Number(over.headers.get("Retry-After"));
		expect(wait).toBeGreaterThan(0);
		expect(wait).toBeLessThanOrEqual(secretFetchLimit.windowMs / 1000);
		expect(await over.json()).toMatchObject({ fix: `Try again in ${wait} seconds` });
		expect(other.status).toBe(200);
	});
});
