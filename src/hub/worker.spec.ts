import { sign } from "@octokit/webhooks-methods";
import { createExecutionContext, reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { fixtures } from "../../test/fixtures/github.ts";
import {
	adminToken,
	connect,
	deliver,
	hubFetch,
	issueToken,
	nextEvent,
	readBacklog,
	webhookSecret,
} from "../../test/hub.ts";
import { paths, secretFingerprint } from "../events/protocol.ts";
import pkg from "../../package.json" with { type: "json" };
import { hashToken } from "./tokens.ts";
import worker from "./worker.ts";

afterEach(async () => {
	await reset();
});

describe("POST /webhook", () => {
	it("should store a signed delivery and return its seq", async () => {
		// Act
		const response = await deliver(fixtures["pull_request.opened"]);

		// Assert
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ seq: 1, duplicate: false });
	});

	it("should reject a delivery signed with another secret and store nothing", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);

		// Act
		const response = await deliver(fixtures["pull_request.opened"], { secret: "not-the-secret" });
		const { hello } = await readBacklog(await connect(token, 0));

		// Assert
		expect(response.status).toBe(401);
		expect(hello.seq).toBe(0);
	});

	it("should reject a missing or malformed signature", async () => {
		// Arrange
		const headers = {
			"Content-Type": "application/json",
			"X-GitHub-Event": "ping",
			"X-GitHub-Delivery": "d1",
		};

		// Act
		const missing = await hubFetch(paths.webhook, { method: "POST", headers, body: "{}" });
		const notHex = await hubFetch(paths.webhook, {
			method: "POST",
			headers: { ...headers, "X-Hub-Signature-256": "sha256=zz" },
			body: "{}",
		});

		// Assert
		expect(missing.status).toBe(401);
		expect(notHex.status).toBe(401);
	});

	it("should refuse a signed body that isn't JSON", async () => {
		// Arrange
		const body = "not json";

		// Act
		const response = await hubFetch(paths.webhook, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-GitHub-Event": "ping",
				"X-GitHub-Delivery": "d1",
				"X-Hub-Signature-256": await sign(webhookSecret, body),
			},
			body,
		});

		// Assert
		expect(response.status).toBe(400);
	});

	it("should give a redelivery its first seq instead of a new one", async () => {
		// Arrange
		await deliver(fixtures["pull_request.opened"], { delivery: "same" });

		// Act
		const again = await deliver(fixtures["pull_request.opened"], { delivery: "same" });

		// Assert
		expect(await again.json()).toEqual({ seq: 1, duplicate: true });
	});

	it("should refuse form-encoded deliveries and say how to fix the hook", async () => {
		// Act
		const response = await hubFetch(paths.webhook, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				"X-GitHub-Event": "ping",
				"X-GitHub-Delivery": "d",
			},
			body: "payload=%7B%7D",
		});

		// Assert
		expect(response.status).toBe(415);
		expect(await response.json()).toMatchObject({
			fix: expect.stringContaining("application/json"),
		});
	});

	it("should refuse requests that aren't GitHub deliveries", async () => {
		// Act
		const noHeaders = await hubFetch(paths.webhook, { method: "POST", body: "{}" });
		const get = await hubFetch(paths.webhook);

		// Assert
		expect(noHeaders.status).toBe(400);
		expect(get.status).toBe(405);
	});

	it("should say how to set the secret when the Worker has none", async () => {
		// Arrange
		const request = new Request(`https://hub.test${paths.webhook}`, { method: "POST" });

		// Act
		const response = await worker.fetch(
			request,
			{ ...env, WEBHOOK_SECRET: "" },
			createExecutionContext(),
		);

		// Assert
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			fix: "Ask the hub's owner to run `rly setup --yes`",
		});
	});
});

describe("GET /events/<seq>", () => {
	it("should keep only the summary of a payload too big for one SQLite value", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);
		const huge = structuredClone(fixtures["pull_request.opened"]);
		Object.assign(huge.payload.pull_request, { body: randomText(6_000_000) });

		// Act
		const delivered = await deliver(huge);
		const response = await hubFetch(`${paths.events}/1`, {
			headers: { Authorization: `Bearer ${token}` },
		});

		// Assert
		expect(delivered.status).toBe(202);
		expect(response.status).toBe(410);
	});

	it("should return the exact payload GitHub sent", async () => {
		// Arrange
		const fixture = fixtures["workflow_job.completed"];
		await deliver(fixture);
		const token = await issueToken("laptop", ["*"]);

		// Act
		const response = await hubFetch(`${paths.events}/1`, {
			headers: { Authorization: `Bearer ${token}` },
		});

		// Assert
		expect(response.status).toBe(200);
		expect(response.headers.get("X-GitHub-Event")).toBe("workflow_job");
		expect(await response.json()).toEqual(fixture.payload);
	});

	it("should hide events outside the token's repos", async () => {
		// Arrange
		await deliver(fixtures["pull_request.opened"], { repo: "bnb/swipe" });
		const token = await issueToken("v10101a", ["cutenode/*"]);

		// Act
		const response = await hubFetch(`${paths.events}/1`, {
			headers: { Authorization: `Bearer ${token}` },
		});

		// Assert
		expect(response.status).toBe(404);
	});

	it("should need a token", async () => {
		// Arrange
		await deliver(fixtures["pull_request.opened"]);

		// Act
		const response = await hubFetch(`${paths.events}/1`);

		// Assert
		expect(response.status).toBe(401);
	});
});

describe("/admin/tokens", () => {
	it("should create, list and revoke tokens", async () => {
		// Arrange
		const admin = { Authorization: `Bearer ${adminToken}` };
		const token = await issueToken("laptop", ["cutenode/*"]);

		// Act
		const listed = await (await hubFetch(paths.tokens, { headers: admin })).json();
		const removed = await hubFetch(`${paths.tokens}/laptop`, { method: "DELETE", headers: admin });
		const removedAgain = await hubFetch(`${paths.tokens}/laptop`, {
			method: "DELETE",
			headers: admin,
		});

		// Assert
		expect(token).toMatch(/^rly_[\da-f]{64}$/);
		expect(listed).toEqual([
			{
				name: "laptop",
				repos: ["cutenode/*"],
				createdAt: expect.any(String),
				lastSeenAt: undefined,
			},
		]);
		expect(removed.status).toBe(204);
		expect(removedAgain.status).toBe(404);
	});

	it("should change a token's repos without rotating it or closing its sockets", async () => {
		// Arrange
		const admin = { Authorization: `Bearer ${adminToken}` };
		const token = await issueToken("laptop", ["cutenode/nodevu"]);
		const stream = await connect(token);
		await readBacklog(stream);

		// Act
		const patched = await hubFetch(`${paths.tokens}/laptop`, {
			method: "PATCH",
			headers: admin,
			body: JSON.stringify({ repos: ["cutenode/docov"] }),
		});
		await deliver(fixtures["pull_request.opened"], { repo: "cutenode/docov" });
		const unknown = await hubFetch(`${paths.tokens}/nobody`, {
			method: "PATCH",
			headers: admin,
			body: '{"repos":["*"]}',
		});

		// Assert
		expect(await patched.json()).toEqual({ name: "laptop", repos: ["cutenode/docov"] });
		expect(await nextEvent(stream)).toMatchObject({ repo: "cutenode/docov" });
		expect(await readBacklog(await connect(token))).toMatchObject({ hello: { type: "hello" } });
		expect(unknown.status).toBe(404);
	});

	it("should say how to turn token management on when the Worker has no admin token", async () => {
		// Arrange
		const request = new Request(`https://hub.test${paths.tokens}`);

		// Act
		const response = await worker.fetch(
			request,
			{ ...env, ADMIN_TOKEN: "" },
			createExecutionContext(),
		);

		// Assert
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			fix: "Ask the hub's owner to run `rly setup --yes`",
		});
	});

	it("should refuse other methods and a body that isn't JSON", async () => {
		// Arrange
		const admin = { Authorization: `Bearer ${adminToken}` };

		// Act
		const postList = await hubFetch(paths.tokens, { method: "POST", headers: admin });
		const post = await hubFetch(`${paths.tokens}/laptop`, { method: "POST", headers: admin });
		const notJson = await hubFetch(`${paths.tokens}/laptop`, {
			method: "PUT",
			headers: admin,
			body: "{",
		});

		// Assert
		expect([postList.status, post.status, notJson.status]).toEqual([405, 405, 400]);
	});

	it("should refuse a wrong admin token", async () => {
		// Act
		const response = await hubFetch(paths.tokens, { headers: { Authorization: "Bearer guess" } });

		// Assert
		expect(response.status).toBe(401);
	});

	it("should refuse bad names and bad repo patterns", async () => {
		// Arrange
		const admin = { Authorization: `Bearer ${adminToken}` };

		// Act
		const badName = await hubFetch(`${paths.tokens}/-x`, {
			method: "PUT",
			headers: admin,
			body: '{"repos":["*"]}',
		});
		const badRepos = await hubFetch(`${paths.tokens}/laptop`, {
			method: "PUT",
			headers: admin,
			body: '{"repos":["cutenode"]}',
		});

		// Assert
		expect(badName.status).toBe(400);
		expect(badRepos.status).toBe(400);
	});

	it("should store only a hash of each token", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);

		// Act
		const stored = await runInDurableObject(env.HUB.getByName("hub"), (_hub, state) =>
			state.storage.sql.exec<{ hash: string }>("SELECT hash FROM tokens").toArray(),
		);

		// Assert
		expect(stored).toEqual([{ hash: await hashToken(token) }]);
		expect(stored[0]?.hash).not.toContain(token.slice("rly_".length));
	});
});

describe("GET /health", () => {
	it("should give the version and say both secrets are set, without their values", async () => {
		// Act
		const response = await hubFetch(paths.health);
		const text = await response.text();

		// Assert
		expect(response.status).toBe(200);
		expect(JSON.parse(text)).toEqual({
			service: "rly",
			version: pkg.version,
			secrets: {
				WEBHOOK_SECRET: await secretFingerprint(webhookSecret),
				ADMIN_TOKEN: await secretFingerprint(adminToken),
			},
		});
		expect(text).not.toContain(webhookSecret);
		expect(text).not.toContain(adminToken);
	});

	it("should say which secrets are missing, with no token needed", async () => {
		// Act
		const response = await worker.fetch(
			new Request(`https://hub.test${paths.health}`),
			{ ...env, ADMIN_TOKEN: "" },
			createExecutionContext(),
		);

		// Assert
		expect(await response.json()).toMatchObject({
			secrets: { WEBHOOK_SECRET: expect.stringMatching(/^[\da-f]{64}$/), ADMIN_TOKEN: null },
		});
	});

	it("should only answer GET", async () => {
		expect((await hubFetch(paths.health, { method: "POST" })).status).toBe(405);
	});
});

it("should answer unknown routes with 404", async () => {
	expect((await hubFetch("/nope")).status).toBe(404);
});

// Helpers

/** Random hex, which gzip can only halve, so it stays big once stored. */
function randomText(length: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(65_536));
	const chunk = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return chunk.repeat(Math.ceil(length / chunk.length)).slice(0, length);
}
