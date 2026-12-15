import { createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goodToken, startFakeHub, type FakeHub } from "../../test/fake-hub.ts";
import { subscribe, type Item, type Ready } from "./client.ts";
import { CliError } from "./errors.ts";

let hub: FakeHub;
let stop: AbortController;

beforeEach(async () => {
	hub = await startFakeHub();
	stop = new AbortController();
});

afterEach(async () => {
	vi.useRealTimers();
	stop.abort();
	await hub.close();
});

describe("subscribe", () => {
	it("should replay the backlog after since, say it's ready, then stream live events", async () => {
		// Arrange
		hub.push();
		hub.push();
		hub.push();
		const items = stream({ since: 1 });

		// Act
		const backlog = [await items.next(), await items.next(), await items.next()];
		hub.push();
		const live = await items.next();

		// Assert
		expect(backlog).toEqual([
			expect.objectContaining({ type: "event", event: expect.objectContaining({ seq: 2 }) }),
			expect.objectContaining({ type: "event", event: expect.objectContaining({ seq: 3 }) }),
			{ type: "ready", hubId: "hub-1", seq: 3, replayed: 2, resumedFrom: 1 },
		]);
		expect(live).toMatchObject({ type: "event", event: { seq: 4 } });
	});

	it("should start live only without since, and resume from there after a drop", async () => {
		// Arrange
		hub.push();
		const items = stream({});
		const first = await items.next();

		// Act
		hub.drop();
		hub.push();
		const afterDrop = [await items.next(), await items.next()];

		// Assert
		expect(first).toEqual({ type: "ready", hubId: "hub-1", seq: 1, replayed: 0 });
		expect(hub.connections).toEqual([null, 1]);
		expect(afterDrop).toEqual([
			expect.objectContaining({ event: expect.objectContaining({ seq: 2 }) }),
			expect.objectContaining({
				type: "ready",
				seq: 2,
				replayed: 1,
				resumedFrom: 1,
				downMs: expect.any(Number),
			}),
		]);
	});

	it("should say which seqs retention dropped while it was away", async () => {
		// Arrange
		hub.push();
		const items = stream({ since: 1 });
		await items.next();
		hub.drop();
		for (let i = 0; i < 4; i += 1) hub.push();
		hub.retainFrom(4);

		// Act
		const resumed = await readyAfterEvents(items);

		// Assert
		expect(resumed.missed).toEqual({ from: 2, to: 3 });
	});

	it("should take everything from a hub that was reset, then follow its new seqs", async () => {
		// Arrange
		hub.push();
		hub.push();
		const items = stream({ since: 2 });
		await items.next();
		hub.drop();
		hub.reset();
		hub.push();

		// Act
		const event = await items.next();
		const ready = await items.next();
		hub.drop();
		hub.push();
		await items.next();

		// Assert
		expect(event).toMatchObject({ event: { seq: 1 } });
		expect(ready).toMatchObject({ type: "ready", reset: true, resumedFrom: 2 });
		expect(hub.connections).toEqual([2, 2, 1]);
	});

	it("should catch a reset hub that has already passed the old cursor", async () => {
		// Arrange
		hub.push();
		hub.push();
		const items = stream({ since: 2 });
		await items.next();
		hub.drop();
		hub.reset();
		hub.push();
		hub.push();
		hub.push();

		// Act
		const replayed = [await items.next(), await items.next(), await items.next()];
		const ready = await items.next();

		// Assert
		expect(replayed).toEqual(
			[1, 2, 3].map((seq) => ({
				type: "event",
				event: expect.objectContaining({ seq }),
				reset: true,
			})),
		);
		expect(ready).toMatchObject({ type: "ready", reset: true, resumedFrom: 2, hubId: "hub-2" });
	});

	it("should survive a handshake that never finishes, and keep trying", async () => {
		// Arrange
		const accepted: Socket[] = [];
		const silent = createServer((socket) => accepted.push(socket));
		await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
		const { port } = silent.address() as AddressInfo;

		// Act
		const items = stream({ hub: `http://127.0.0.1:${port}`, heartbeatMs: 20 });
		const pending = items.next().catch(() => undefined);
		await until(() => accepted.length >= 2);
		stop.abort();
		await pending;
		for (const socket of accepted) socket.destroy();
		await new Promise((resolve) => silent.close(resolve));

		// Assert
		expect(accepted.length).toBeGreaterThanOrEqual(2);
	});

	it("should stop between reconnects when stopped", async () => {
		// Arrange
		const gone = await startFakeHub();
		const url = gone.url;
		await gone.close();
		const generator = subscribe({
			hub: url,
			token: goodToken,
			signal: stop.signal,
			maxBackoffMs: 60_000,
		});

		// Act
		const pending = generator.next();
		await sleep(50);
		stop.abort();

		// Assert
		expect(await pending).toEqual({ value: undefined, done: true });
	});

	it("should skip text that isn't a frame", async () => {
		// Arrange
		const items = stream({});
		await items.next();

		// Act
		hub.sendRaw('{"type":"from-the-future"}');
		hub.push();
		const next = await items.next();

		// Assert
		expect(next).toMatchObject({ type: "event", event: { seq: 1 } });
	});

	it("should keep a socket whose pings are answered", async () => {
		// Arrange
		// Only the heartbeat's clock is fake, so a tick comes only once the last pong was read.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const items = stream({ heartbeatMs: 10 });
		await items.next();

		// Act
		for (let pongs = 1; pongs <= 3; pongs += 1) {
			vi.advanceTimersByTime(10);
			await until(() => hub.pongsRead === pongs);
		}
		hub.push();
		const live = await items.next();

		// Assert
		expect(live).toMatchObject({ event: { seq: 1 } });
		expect(hub.connections).toEqual([null]);
	});

	it("should drop a socket whose pings go unanswered and reconnect", async () => {
		// Arrange
		hub.answerPings = false;
		const items = stream({ heartbeatMs: 20 });
		await items.next();

		// Act
		const ready = await items.next();

		// Assert
		expect(ready).toMatchObject({ type: "ready", resumedFrom: 0 });
		expect(hub.connections.length).toBeGreaterThanOrEqual(2);
	});

	it("should stop with a fix when the hub refuses the token", async () => {
		// Act
		const error = await stream({ token: "rly_wrong" })
			.next()
			.catch((caught: unknown) => caught);

		// Assert
		expect(error).toBeInstanceOf(CliError);
		expect(error).toMatchObject({
			message: "the hub refused this token",
			fix: expect.stringContaining("RLY_TOKEN=<token> rly setup --connect"),
		});
	});

	it("should stop when the URL isn't a hub", async () => {
		// Act
		const error = await stream({ hub: `${hub.url}/nothing-here` })
			.next()
			.catch((caught: unknown) => caught);

		// Assert
		expect(error).toMatchObject({ message: expect.stringContaining("no rly hub") });
	});

	it("should stop when the token is revoked", async () => {
		// Arrange
		const items = stream({});
		await items.next();

		// Act
		hub.revoke();
		const error = await items.next().catch((caught: unknown) => caught);

		// Assert
		expect(error).toMatchObject({ message: "the hub refused this token", why: "It was revoked" });
	});

	it("should always deliver every event exactly once, in order, whatever drops happen", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }),
				async (dropAfter) => {
					// Arrange
					const local = await startFakeHub();
					const done = new AbortController();
					const items = subscribe({
						hub: local.url,
						token: goodToken,
						since: 0,
						signal: done.signal,
						maxBackoffMs: 5,
					});
					const seen: number[] = [];

					// Act
					// Each event is read before the next drop, so a reconnect has to skip what was seen.
					for (const drop of dropAfter) {
						local.push();
						for (;;) {
							const { value } = await items.next();
							if (value?.type !== "event") continue;
							seen.push(value.event.seq);
							break;
						}
						if (drop) local.drop();
					}
					done.abort();
					await local.close();

					// Assert
					expect(seen).toEqual(dropAfter.map((_, index) => index + 1));
				},
			),
			{ numRuns: 25 },
		);
	});
});

// Helpers

function stream(options: { since?: number; token?: string; hub?: string; heartbeatMs?: number }): {
	next(): Promise<Item>;
} {
	const generator = subscribe({
		hub: options.hub ?? hub.url,
		token: options.token ?? goodToken,
		since: options.since,
		signal: stop.signal,
		maxBackoffMs: 5,
		...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
	});
	return {
		next: async () => {
			const { value, done } = await generator.next();
			if (done) throw new Error("the stream ended");
			return value;
		},
	};
}

async function until(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !condition(); i += 1) await sleep(10);
	if (!condition()) throw new Error("timed out waiting for a condition");
}

async function readyAfterEvents(items: { next(): Promise<Item> }): Promise<Ready> {
	for (;;) {
		const item = await items.next();
		if (item.type === "ready") return item;
	}
}
