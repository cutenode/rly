import {
	evictDurableObject,
	reset,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { fixtures, type Fixture } from "../../test/fixtures/github.ts";
import {
	adminToken,
	connect,
	deliver,
	deliverSeq,
	hubFetch,
	issueToken,
	nextEvent,
	readBacklog,
} from "../../test/hub.ts";
import { closeCodes, paths } from "../events/protocol.ts";
import type { EventSummary } from "../events/summary.ts";
import { bounds, insertEvent, retention } from "./store.ts";

afterEach(async () => {
	await reset();
});

describe("the event stream", () => {
	it("should send live events to a client that asked for no backlog", async () => {
		// Arrange
		await deliver(fixtures["pull_request.opened"]);
		const stream = await connect(await issueToken("laptop", ["*"]));
		const { hello } = await readBacklog(stream);

		// Act
		await deliver(fixtures["check_run.completed"]);
		const event = await nextEvent(stream);

		// Assert
		expect(hello).toEqual({ type: "hello", hub: expect.any(String), seq: 1, oldest: 1, replay: 0 });
		expect(event).toMatchObject({ seq: 2, kind: "check_run", prs: [2], conclusion: "failure" });
	});

	it("should replay what came after since, then carry on live", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);
		for (const name of [
			"pull_request.opened",
			"check_run.completed",
			"workflow_run.completed",
		] as const) {
			await deliver(fixtures[name]);
		}

		// Act
		const stream = await connect(token, 1);
		const { seqs } = await readBacklog(stream);
		await deliver(fixtures["pull_request.closed"]);
		const live = await nextEvent(stream);

		// Assert
		expect(seqs).toEqual([2, 3]);
		expect(live.seq).toBe(4);
	});

	it("should send each token only its repos' events", async () => {
		// Arrange
		const token = await issueToken("v10101a", ["cutenode/*"]);
		await deliver(fixtures["pull_request.opened"], { repo: "bnb/swipe" });
		await deliver(fixtures["pull_request.opened"], { repo: "cutenode/nodevu" });

		// Act
		const stream = await connect(token, 0);
		const { seqs } = await readBacklog(stream);
		await deliver(fixtures["pull_request.closed"], { repo: "bnb/swipe" });
		await deliver(fixtures["pull_request.closed"], { repo: "cutenode/nodevu" });
		const live = await nextEvent(stream);

		// Assert
		expect(seqs).toEqual([2]);
		expect(live).toMatchObject({ seq: 4, repo: "cutenode/nodevu" });
	});

	it("should replay everything when since is past the newest seq, as after a hub reset", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);
		await deliver(fixtures["pull_request.opened"]);
		await deliver(fixtures["pull_request.closed"]);

		// Act
		const { hello, seqs } = await readBacklog(await connect(token, 99));

		// Assert
		expect(hello.seq).toBe(2);
		expect(seqs).toEqual([1, 2]);
	});

	it("should replay everything to a client resuming from another hub, even below the newest seq", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);
		for (const name of [
			"pull_request.opened",
			"check_run.completed",
			"pull_request.closed",
		] as const) {
			await deliver(fixtures[name]);
		}
		const { hello } = await readBacklog(await connect(token));

		// Act
		const sameHub = await readBacklog(await connect(token, 1, withHub(hello.hub)));
		const otherHub = await readBacklog(await connect(token, 1, withHub("an-old-hub")));

		// Assert
		expect(sameHub.seqs).toEqual([2, 3]);
		expect(otherHub.seqs).toEqual([1, 2, 3]);
	});

	it("should keep sockets and seq across an eviction", async () => {
		// Arrange
		const stream = await connect(await issueToken("laptop", ["*"]));
		await readBacklog(stream);
		await deliver(fixtures["pull_request.opened"]);
		await nextEvent(stream);

		// Act
		await evictDurableObject(env.HUB.getByName("hub"));
		await deliver(fixtures["pull_request.closed"]);
		const afterEviction = await nextEvent(stream);

		// Assert
		expect(afterEviction.seq).toBe(2);
	});

	it("should answer ping with pong", async () => {
		// Arrange
		const { socket } = await connect(await issueToken("laptop", ["*"]));
		const reply = new Promise<unknown>((resolve) => {
			socket.addEventListener("message", ({ data }) => {
				if (data === "pong") resolve(data);
			});
		});

		// Act
		socket.send("ping");

		// Assert
		expect(await reply).toBe("pong");
	});

	it("should refuse a missing or unknown token, a bad since and a plain GET", async () => {
		// Arrange
		await issueToken("laptop", ["*"]);
		const upgrade = { Upgrade: "websocket" };

		// Act
		const missing = await hubFetch(paths.events, { headers: upgrade });
		const unknown = await hubFetch(paths.events, {
			headers: { ...upgrade, Authorization: "Bearer rly_nope" },
		});
		const token = await issueToken("desk", ["*"]);
		const badSince = await hubFetch(`${paths.events}?since=-1`, {
			headers: { ...upgrade, Authorization: `Bearer ${token}` },
		});
		const plain = await hubFetch(paths.events, { headers: { Authorization: `Bearer ${token}` } });

		// Assert
		expect([missing.status, unknown.status, badSince.status, plain.status]).toEqual([
			401, 401, 400, 426,
		]);
	});
});

describe("token revocation", () => {
	it("should close a revoked token's sockets and refuse it after", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);
		const stream = await connect(token);

		// Act
		await hubFetch(`${paths.tokens}/laptop`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${adminToken}` },
		});
		const code = await stream.closed;
		const retry = await hubFetch(paths.events, {
			headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
		});

		// Assert
		expect(code).toBe(closeCodes.tokenRevoked);
		expect(retry.status).toBe(401);
	});

	it("should retire the old value when a token is issued again", async () => {
		// Arrange
		const first = await issueToken("laptop", ["*"]);

		// Act
		const second = await issueToken("laptop", ["*"]);
		const old = await hubFetch(paths.events, {
			headers: { Upgrade: "websocket", Authorization: `Bearer ${first}` },
		});

		// Assert
		expect(second).not.toBe(first);
		expect(old.status).toBe(401);
	});
});

describe("pull requests from branches", () => {
	it("should file a failed job under the pull request open on its branch", async () => {
		// Arrange
		await deliver(pullRequest(2, "changes", base));
		await deliver(runOn(100, "changes", base), { repo: base });

		// Act
		const job = await eventAt(await deliverSeq(failedJob(100, "changes")));

		// Assert
		expect(job.prs).toEqual([2]);
	});

	it("should file same-named branches in a fork and in the repo under their own pull requests", async () => {
		// Arrange
		await deliver(pullRequest(10, "bnb/foo", base));
		await deliver(pullRequest(11, "bnb/foo", "evil/fork"));

		// Act
		const ourRun = await eventAt(await deliverSeq(runOn(100, "bnb/foo", base), { repo: base }));
		const forkRun = await eventAt(
			await deliverSeq(runOn(101, "bnb/foo", "evil/fork"), { repo: base }),
		);
		const ourJob = await eventAt(await deliverSeq(failedJob(100, "bnb/foo")));
		const forkJob = await eventAt(await deliverSeq(failedJob(101, "bnb/foo")));

		// Assert
		expect([ourRun.prs, forkRun.prs]).toEqual([[10], [11]]);
		expect([ourJob.prs, forkJob.prs]).toEqual([[10], [11]]);
	});

	it("should file a push to a pull request's branch under it", async () => {
		// Arrange
		await deliver(pullRequest(2, "changes", base));
		const push = structuredClone(fixtures["push.branch"]);
		Object.assign(push.payload, { ref: "refs/heads/changes" });

		// Act
		const pushed = await eventAt(await deliverSeq(push));

		// Assert
		expect(pushed.prs).toEqual([2]);
	});

	it("should not learn from a pull request whose fork was deleted", async () => {
		// Arrange
		await deliver(pullRequest(12, "bnb/foo", null));
		await deliver(runOn(102, "bnb/foo", base), { repo: base });

		// Act
		const job = await eventAt(await deliverSeq(failedJob(102, "bnb/foo")));

		// Assert
		expect(job.prs).toEqual([]);
	});

	it("should leave prs empty for events it can't place on a branch", async () => {
		// Arrange
		const { repository: _repository, ...pingPayload } = fixtures.ping.payload;
		const orgPing = {
			kind: "ping",
			payload: { ...pingPayload, organization: { login: "cutenode" } },
		};

		// Act
		const tag = await eventAt(await deliverSeq(fixtures["push.tag-deleted"]));
		const org = await eventAt(await deliverSeq(orgPing));
		const run = await eventAt(await deliverSeq(runOn(103, "changes", null), { repo: base }));

		// Assert
		expect([tag.prs, org.prs, run.prs]).toEqual([[], [], []]);
	});

	it("should not file a job whose run it never saw", async () => {
		// Arrange
		await deliver(pullRequest(2, "changes", base));

		// Act
		const job = await eventAt(await deliverSeq(failedJob(999, "changes")));

		// Assert
		expect(job.prs).toEqual([]);
	});

	it("should forget the branch once the pull request closes", async () => {
		// Arrange
		await deliver(pullRequest(2, "changes", base));
		await deliver(fixtures["pull_request.closed"]);
		await deliver(runOn(100, "changes", base), { repo: base });

		// Act
		const job = await eventAt(await deliverSeq(failedJob(100, "changes")));

		// Assert
		expect(job.prs).toEqual([]);
	});
});

describe("retention", () => {
	it("should stop scheduling once nothing is left to expire", async () => {
		// Arrange
		await deliver(fixtures["pull_request.opened"]);
		const hub = env.HUB.getByName("hub");
		await runInDurableObject(hub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE events SET received_at = ?",
				Date.now() - retention.maxAgeMs - 1,
			);
		});

		// Act
		await runDurableObjectAlarm(hub);
		const again = await runDurableObjectAlarm(hub);

		// Assert
		expect(again).toBe(false);
	});

	it("should drop events older than 7 days when the alarm runs", async () => {
		// Arrange
		await deliver(fixtures["pull_request.opened"]);
		await deliver(fixtures["pull_request.closed"]);
		const hub = env.HUB.getByName("hub");
		await runInDurableObject(hub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE events SET received_at = ? WHERE seq = 1",
				Date.now() - retention.maxAgeMs - 1,
			);
		});

		// Act
		const ran = await runDurableObjectAlarm(hub);
		const { hello, seqs } = await readBacklog(await connect(await issueToken("laptop", ["*"]), 0));

		// Assert
		expect(ran).toBe(true);
		expect(hello).toMatchObject({ seq: 2, oldest: 2 });
		expect(seqs).toEqual([2]);
	});
});

describe("storage cost", () => {
	// Workers Free allows 5 million SQLite rows read a day. A query that scans a full hub reads
	// thousands of rows, so a few thousand deliveries a day went over. Every query on these paths
	// walks an index and reads a few rows, so 50 leaves room for new lookups but not for a scan.
	const maxRowsRead = 50;

	it("should read only a few rows per delivery when the hub is full", async () => {
		// Arrange
		const hub = await fullHub();
		const body = JSON.stringify(fixtures["pull_request.opened"].payload);

		// Act
		const { read, result, kept } = await runInDurableObject(hub, async (instance, state) => {
			const sql = state.storage.sql;
			const counted = await rowsReadBy(sql, () =>
				instance.ingest("pull_request", "measured", body),
			);
			return { ...counted, kept: bounds(sql) };
		});

		// Assert
		expect(result).toMatchObject({ ok: true, seq: retention.maxEvents + 1 });
		expect(kept).toEqual({ seq: retention.maxEvents + 1, oldest: 2 });
		expect(read).toBeGreaterThan(0);
		expect(read).toBeLessThanOrEqual(maxRowsRead);
	});

	it("should read only a few rows per alarm when nothing has expired", async () => {
		// Arrange
		const hub = await fullHub();

		// Act
		const { read, kept } = await runInDurableObject(hub, async (instance, state) => {
			const counted = await rowsReadBy(state.storage.sql, () => instance.alarm());
			return { ...counted, kept: bounds(state.storage.sql) };
		});

		// Assert
		expect(kept).toEqual({ seq: retention.maxEvents, oldest: 1 });
		expect(read).toBeGreaterThan(0);
		expect(read).toBeLessThanOrEqual(maxRowsRead);
	});
});

// Helpers

/** A hub holding as many fresh events as retention keeps, and as many branch and run links. */
async function fullHub() {
	const hub = env.HUB.getByName("hub");
	await runInDurableObject(hub, (_instance, state) => {
		const sql = state.storage.sql;
		const now = Date.now();
		for (let i = 0; i < retention.maxEvents; i += 1) {
			insertEvent(sql, {
				delivery: `seed-${i}`,
				receivedAt: now,
				fields: { kind: "ping", prs: [] },
				payload: null,
			});
			sql.exec(
				"INSERT INTO branch_prs (repo, head_repo, branch, pr, seen_at) VALUES (?, ?, ?, ?, ?)",
				base,
				base,
				`branch-${i}`,
				i,
				now,
			);
			sql.exec(
				"INSERT INTO run_heads (repo, run_id, head_repo, seen_at) VALUES (?, ?, ?, ?)",
				base,
				i,
				base,
				now,
			);
		}
	});
	return hub;
}

/** Runs `act` and sums the rows read by every query it sent to `sql`. */
async function rowsReadBy<T>(
	sql: SqlStorage,
	act: () => Promise<T>,
): Promise<{ read: number; result: T }> {
	const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
	const exec = sql.exec;
	sql.exec = ((query: string, ...bindings: unknown[]) => {
		const cursor = exec.call(sql, query, ...bindings);
		cursors.push(cursor);
		return cursor;
	}) as SqlStorage["exec"];
	try {
		const result = await act();
		return { read: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0), result };
	} finally {
		sql.exec = exec;
	}
}

/** Connects as a client that last saw hub instance `id`. */
function withHub(id: string) {
	return (path: string, init?: RequestInit) => hubFetch(`${path}&hub=${id}`, init);
}

/** The repo every fixture below is in. */
const base = "Codertocat/Hello-World";

function pullRequest(number: number, branch: string, headRepo: string | null): Fixture {
	const opened = structuredClone(fixtures["pull_request.opened"]);
	Object.assign(opened.payload.pull_request, { number });
	Object.assign(opened.payload.pull_request.head, {
		ref: branch,
		repo:
			headRepo === null ? null : { ...opened.payload.pull_request.head.repo, full_name: headRepo },
	});
	return opened;
}

/** A run for a fork's branch, like GitHub sends it: no pull requests listed. */
function runOn(id: number, branch: string, headRepo: string | null): Fixture {
	const run = structuredClone(fixtures["workflow_run.requested"]);
	Object.assign(run.payload.workflow_run, {
		id,
		head_branch: branch,
		pull_requests: [],
		head_repository:
			headRepo === null
				? null
				: { ...run.payload.workflow_run.head_repository, full_name: headRepo },
	});
	return run;
}

function failedJob(runId: number, branch: string): Fixture {
	const job = structuredClone(fixtures["workflow_job.completed"]);
	Object.assign(job.payload.workflow_job, { run_id: runId, head_branch: branch });
	return job;
}

async function eventAt(seq: number): Promise<EventSummary> {
	const stream = await connect(await issueToken(`reader-${seq}`, ["*"]), seq - 1);
	const { events } = await readBacklog(stream);
	const [event] = events;
	if (!event) throw new Error(`no event ${seq}`);
	return event;
}
