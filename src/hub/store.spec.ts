import * as fc from "fast-check";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fixtures } from "../../test/fixtures/github.ts";
import { connect, nextEvent, readBacklog } from "../../test/hub.ts";
import { inScope } from "../events/filter.ts";
import {
	bounds,
	capEvents,
	eventsAfter,
	insertEvent,
	prune,
	retention,
	type Retention,
} from "./store.ts";

// Each run reuses its test's hub and sets up in one commit. A new hub is a new SQLite file on
// disk and every commit syncs, so a hub per run and a commit per write timed out on a busy disk.
const runs = { numRuns: 40 };
let hubs = 0;

describe("retention", () => {
	it("should keep exactly the newest 5,000 events", async () => {
		// Arrange
		const stub = freshHub();

		// Act
		const kept = await runInDurableObject(stub, (_hub, state) => {
			const sql = state.storage.sql;
			for (let i = 0; i < retention.maxEvents + 1; i += 1) insert(sql, i, 0);
			prune(sql, 0);
			return eventsAfter(sql, 0).map((event) => event.seq);
		});

		// Assert
		expect(kept).toHaveLength(retention.maxEvents);
		expect(kept[0]).toBe(2);
	});

	it("should always keep exactly the events inside both limits and never reuse a seq", async () => {
		// Arrange
		const stub = freshHub();

		await fc.assert(
			fc.asyncProperty(
				fc.record({
					maxEvents: fc.integer({ min: 1, max: 20 }),
					maxAgeMs: fc.integer({ min: 1, max: 1000 }),
				}),
				fc.array(fc.record({ gapMs: fc.nat(500), pruneAfter: fc.boolean() })),
				fc.nat(2000),
				async (limits: Retention, steps, finalGapMs) => {
					// Act
					const result = await runInDurableObject(stub, (_hub, state) => {
						const sql = state.storage.sql;
						const base = clearEvents(sql);
						const inserted: { seq: number; at: number }[] = [];
						let now = 0;
						for (const [i, step] of steps.entries()) {
							now += step.gapMs;
							inserted.push({ seq: insert(sql, i, now), at: now });
							if (step.pruneAfter) prune(sql, now, limits);
						}
						now += finalGapMs;
						prune(sql, now, limits);
						const kept = eventsAfter(sql, 0).map((event) => event.seq);
						const before = bounds(sql);
						const next = insert(sql, steps.length, now);
						return { base, inserted, kept, before, next, now };
					});

					// Assert
					const { base, inserted, kept, before, next, now } = result;
					const expected = inserted
						.filter(
							(event, index) =>
								index >= inserted.length - limits.maxEvents && event.at >= now - limits.maxAgeMs,
						)
						.map((event) => event.seq);
					const last = base + inserted.length;
					expect(inserted.map((event) => event.seq)).toEqual(
						inserted.map((_, index) => base + index + 1),
					);
					expect(kept).toEqual(expected);
					expect(before).toEqual({ seq: last, oldest: expected[0] ?? last + 1 });
					expect(next).toBe(last + 1);
				},
			),
			runs,
		);
	});

	it("should keep the same events when each insert caps the count and the alarm expires by age", async () => {
		// Arrange
		const stub = freshHub();

		await fc.assert(
			fc.asyncProperty(
				fc.record({
					maxEvents: fc.integer({ min: 1, max: 20 }),
					maxAgeMs: fc.integer({ min: 1, max: 1000 }),
				}),
				fc.array(fc.record({ gapMs: fc.nat(500), alarmAfter: fc.boolean() })),
				fc.nat(2000),
				async (limits: Retention, steps, finalGapMs) => {
					// Act
					const result = await runInDurableObject(stub, (_hub, state) => {
						const sql = state.storage.sql;
						clearEvents(sql);
						const inserted: { seq: number; at: number }[] = [];
						let mostHeld = 0;
						let now = 0;
						for (const [i, step] of steps.entries()) {
							now += step.gapMs;
							const seq = insert(sql, i, now);
							inserted.push({ seq, at: now });
							capEvents(sql, seq, limits);
							mostHeld = Math.max(mostHeld, eventsAfter(sql, 0).length);
							if (step.alarmAfter) prune(sql, now, limits);
						}
						now += finalGapMs;
						prune(sql, now, limits);
						const kept = eventsAfter(sql, 0).map((event) => event.seq);
						return { inserted, kept, mostHeld, now };
					});

					// Assert
					const { inserted, kept, mostHeld, now } = result;
					expect(mostHeld).toBeLessThanOrEqual(limits.maxEvents);
					const expected = inserted
						.filter(
							(event, index) =>
								index >= inserted.length - limits.maxEvents && event.at >= now - limits.maxAgeMs,
						)
						.map((event) => event.seq);
					expect(kept).toEqual(expected);
				},
			),
			runs,
		);
	});

	it("should drop branch and run links older than the age limit and keep the rest", async () => {
		// Arrange
		const stub = freshHub();
		const limits = { maxAgeMs: 100, maxEvents: 10 };

		// Act
		const kept = await runInDurableObject(stub, (_hub, state) => {
			const sql = state.storage.sql;
			for (const seenAt of [0, 99, 100, 150]) {
				sql.exec(
					"INSERT INTO branch_prs (repo, head_repo, branch, pr, seen_at) VALUES ('a/b', 'a/b', 'main', ?, ?)",
					seenAt,
					seenAt,
				);
				sql.exec(
					"INSERT INTO run_heads (repo, run_id, head_repo, seen_at) VALUES ('a/b', ?, 'a/b', ?)",
					seenAt,
					seenAt,
				);
			}
			prune(sql, 200, limits);
			const seen = (table: string) =>
				sql
					.exec<{ seen_at: number }>(`SELECT seen_at FROM ${table} ORDER BY seen_at`)
					.toArray()
					.map((row) => row.seen_at);
			return { links: seen("branch_prs"), runs: seen("run_heads") };
		});

		// Assert
		expect(kept).toEqual({ links: [100, 150], runs: [100, 150] });
	});
});

describe("seq", () => {
	it("should give each new delivery the next seq and a redelivery its first one", async () => {
		// Arrange
		const stub = freshHub();
		const body = JSON.stringify(fixtures.ping.payload);

		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom("a", "b", "c", "d", "e", "f"), { minLength: 1 }),
				async (deliveries) => {
					// Act
					const { base, results } = await runInDurableObject(stub, (hub, state) =>
						// One transaction, so the run syncs to disk once instead of once per ingest.
						state.storage.transaction(async () => {
							const newest = clearEvents(state.storage.sql);
							const ingested = [];
							for (const delivery of deliveries) {
								ingested.push(await hub.ingest("ping", delivery, body));
							}
							return { base: newest, results: ingested };
						}),
					);

					// Assert
					const firstSeen = [...new Set(deliveries)];
					expect(results).toMatchObject(
						deliveries.map((delivery) => ({
							ok: true,
							seq: base + firstSeen.indexOf(delivery) + 1,
						})),
					);
				},
			),
			runs,
		);
	});
});

describe("resume", () => {
	const repos = ["cutenode/nodevu", "cutenode/docov", "bnb/swipe"];
	const patterns = ["*", "cutenode/*", "cutenode/nodevu", "bnb/*", "bnb/swipe"];

	it("should always replay exactly the in-scope events after since, in order, then the next live one", async () => {
		// Arrange
		const stub = freshHub();
		const { token } = await stub.putToken({ name: "laptop", repos: [] });

		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom(...repos), { maxLength: 15 }),
				fc.subarray(patterns, { minLength: 1 }),
				fc.nat(20),
				fc.constantFrom(...repos),
				async (eventRepos, scope, sinceOffset, liveRepo) => {
					// Arrange
					const base = await runInDurableObject(stub, (hub, state) => {
						const sql = state.storage.sql;
						const newest = clearEvents(sql);
						for (const [index, repo] of eventRepos.entries()) insert(sql, index, Date.now(), repo);
						hub.setTokenRepos({ name: "laptop", repos: scope });
						return newest;
					});
					const since = base + sinceOffset;

					// Act
					const stream = await connect(token, since, (path, init) =>
						stub.fetch(new Request(`https://hub.test${path}`, init)),
					);
					const { hello, seqs } = await readBacklog(stream);
					await stub.ingest("pull_request", "live", withRepo(liveRepo));
					const liveVisible = inScope(scope, { repo: liveRepo });
					const live = liveVisible ? await nextEvent(stream) : undefined;

					// Assert
					const last = base + eventRepos.length;
					const from = since > last ? 0 : since;
					const expected = eventRepos
						.map((repo, index) => ({ repo, seq: base + index + 1 }))
						.filter((event) => event.seq > from && inScope(scope, event))
						.map((event) => event.seq);
					expect(hello).toMatchObject({ seq: last, replay: expected.length });
					expect(seqs).toEqual(expected);
					expect(live?.seq).toBe(liveVisible ? last + 1 : undefined);
					stream.socket.close();
				},
			),
			runs,
		);
	});
});

// Helpers

function freshHub() {
	hubs += 1;
	return env.HUB.getByName(`store-spec-${hubs}`);
}

/** Drops every event, so a run starts empty. Returns the newest seq, which the next event follows. */
function clearEvents(sql: SqlStorage): number {
	sql.exec("DELETE FROM events");
	return bounds(sql).seq;
}

function insert(sql: SqlStorage, index: number, at: number, repo?: string): number {
	return insertEvent(sql, {
		delivery: `delivery-${index}`,
		receivedAt: at,
		fields: { kind: "ping", prs: [], ...(repo !== undefined && { repo }) },
		payload: null,
	}).seq;
}

function withRepo(repo: string): string {
	const { payload } = fixtures["pull_request.opened"];
	return JSON.stringify({ ...payload, repository: { ...payload.repository, full_name: repo } });
}
