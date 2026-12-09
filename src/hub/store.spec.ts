import * as fc from "fast-check";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fixtures } from "../../test/fixtures/github.ts";
import { connect, nextEvent, readBacklog } from "../../test/hub.ts";
import { inScope } from "../events/filter.ts";
import { bounds, eventsAfter, insertEvent, prune, retention, type Retention } from "./store.ts";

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
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					maxEvents: fc.integer({ min: 1, max: 20 }),
					maxAgeMs: fc.integer({ min: 1, max: 1000 }),
				}),
				fc.array(fc.record({ gapMs: fc.nat(500), pruneAfter: fc.boolean() })),
				fc.nat(2000),
				async (limits: Retention, steps, finalGapMs) => {
					// Arrange
					const stub = freshHub();

					// Act
					const result = await runInDurableObject(stub, (_hub, state) => {
						const sql = state.storage.sql;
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
						return { inserted, kept, before, next, now };
					});

					// Assert
					const { inserted, kept, before, next, now } = result;
					const expected = inserted
						.filter(
							(event, index) =>
								index >= inserted.length - limits.maxEvents && event.at >= now - limits.maxAgeMs,
						)
						.map((event) => event.seq);
					expect(inserted.map((event) => event.seq)).toEqual(inserted.map((_, index) => index + 1));
					expect(kept).toEqual(expected);
					expect(before).toEqual({
						seq: inserted.length,
						oldest: expected[0] ?? inserted.length + 1,
					});
					expect(next).toBe(inserted.length + 1);
				},
			),
			runs,
		);
	});
});

describe("seq", () => {
	it("should give each new delivery the next seq and a redelivery its first one", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom("a", "b", "c", "d", "e", "f"), { minLength: 1 }),
				async (deliveries) => {
					// Arrange
					const stub = freshHub();
					const firstSeq = new Map<string, number>();
					const body = JSON.stringify(fixtures.ping.payload);

					for (const delivery of deliveries) {
						// Act
						const result = await stub.ingest("ping", delivery, body);

						// Assert
						const expected = firstSeq.get(delivery) ?? firstSeq.size + 1;
						firstSeq.set(delivery, expected);
						expect(result).toMatchObject({ ok: true, seq: expected });
					}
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
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom(...repos), { maxLength: 15 }),
				fc.subarray(patterns, { minLength: 1 }),
				fc.nat(20),
				fc.constantFrom(...repos),
				async (eventRepos, scope, since, liveRepo) => {
					// Arrange
					const stub = freshHub();
					for (const [index, repo] of eventRepos.entries()) {
						await stub.ingest("pull_request", `d${index}`, withRepo(repo));
					}
					const { token } = await stub.putToken({ name: "laptop", repos: scope });

					// Act
					const stream = await connect(token, since, (path, init) =>
						stub.fetch(new Request(`https://hub.test${path}`, init)),
					);
					const { hello, seqs } = await readBacklog(stream);
					await stub.ingest("pull_request", "live", withRepo(liveRepo));
					const liveVisible = inScope(scope, { repo: liveRepo });
					const live = liveVisible ? await nextEvent(stream) : undefined;

					// Assert
					const from = since > eventRepos.length ? 0 : since;
					const expected = eventRepos
						.map((repo, index) => ({ repo, seq: index + 1 }))
						.filter((event) => event.seq > from && inScope(scope, event))
						.map((event) => event.seq);
					expect(hello).toMatchObject({ seq: eventRepos.length, replay: expected.length });
					expect(seqs).toEqual(expected);
					expect(live?.seq).toBe(liveVisible ? eventRepos.length + 1 : undefined);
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

function insert(sql: SqlStorage, index: number, at: number): number {
	return insertEvent(sql, {
		delivery: `delivery-${index}`,
		receivedAt: at,
		fields: { kind: "ping", prs: [] },
		payload: null,
	}).seq;
}

function withRepo(repo: string): string {
	const { payload } = fixtures["pull_request.opened"];
	return JSON.stringify({ ...payload, repository: { ...payload.repository, full_name: repo } });
}
