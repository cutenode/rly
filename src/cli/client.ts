import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { createLogger } from "evlog";
import { WebSocket } from "ws";
import { closeCodes, parseFrame, paths, ping, pong, type HubFrame } from "../events/protocol.ts";
import type { EventSummary } from "../events/summary.ts";
import type { Connection } from "./config.ts";
import { CliError } from "./errors.ts";

export interface SubscribeOptions extends Connection {
	/** Replay events after this seq first. Leave it out for live events only. */
	since?: number | undefined;
	signal?: AbortSignal | undefined;
	/** How often to check the socket is alive. A ping unanswered for one interval drops it. */
	heartbeatMs?: number;
	/** The longest wait between reconnects. */
	maxBackoffMs?: number;
}

/** Sent once per connection, after its backlog. */
export interface Ready {
	type: "ready";
	/** The newest seq the hub holds. */
	seq: number;
	replayed: number;
	/** The seq this connection resumed from, if it resumed. */
	resumedFrom?: number;
	/** How long the client was disconnected before this connection. */
	downMs?: number;
	/** Seqs retention dropped before this client read them. */
	missed?: { from: number; to: number };
	/** The hub's newest seq was below the cursor: it was reset and the client got all it has. */
	reset?: boolean;
}

export type Item = { type: "event"; event: EventSummary } | Ready;

/**
 * Streams events from a hub, reconnecting with backoff and resuming from the last seq
 * it saw, so a dropped socket, a sleeping laptop or an evicted hub loses nothing.
 * Throws a CliError when the hub refuses the token or isn't a hub.
 */
export async function* subscribe(options: SubscribeOptions): AsyncGenerator<Item> {
	const { signal, heartbeatMs = 30_000, maxBackoffMs = 30_000 } = options;
	let cursor = options.since;
	let attempt = 0;
	let downSince: number | undefined;
	for (;;) {
		if (signal?.aborted) return;
		const resumedFrom = cursor;
		let remaining = 0;
		let ready: Ready | undefined;
		for await (const item of connectOnce(options, cursor, heartbeatMs)) {
			if (item.type === "closed") {
				const fatal = fatalError(item, options.hub);
				if (fatal) throw fatal;
				downSince ??= Date.now();
				log({
					disconnected: { code: item.code, status: item.status, reason: item.reason, cursor },
				});
				break;
			}
			const { frame } = item;
			if (frame.type === "hello") {
				attempt = 0;
				remaining = frame.replay;
				ready = readyFor(frame, resumedFrom, downSince);
				downSince = undefined;
				// A live-only start resumes from here next time.
				cursor ??= frame.seq;
				if (ready.reset) cursor = 0;
				log({ connected: { ...ready, hub: options.hub } });
			} else {
				cursor = Math.max(cursor ?? 0, frame.event.seq);
				yield { type: "event", event: frame.event };
				remaining -= 1;
			}
			if (ready && remaining <= 0) {
				yield ready;
				ready = undefined;
			}
		}
		if (signal?.aborted) return;
		const backoff = Math.min(maxBackoffMs, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);
		attempt += 1;
		await sleep(backoff, undefined, { signal }).catch(() => undefined);
	}
}

function readyFor(
	hello: HubFrame & { type: "hello" },
	resumedFrom: number | undefined,
	downSince: number | undefined,
): Ready {
	const ready: Ready = { type: "ready", seq: hello.seq, replayed: hello.replay };
	if (downSince !== undefined) ready.downMs = Date.now() - downSince;
	if (resumedFrom === undefined) return ready;
	ready.resumedFrom = resumedFrom;
	if (resumedFrom > hello.seq) ready.reset = true;
	else if (hello.oldest > resumedFrom + 1)
		ready.missed = { from: resumedFrom + 1, to: hello.oldest - 1 };
	return ready;
}

type Raw =
	| { type: "frame"; frame: HubFrame }
	| { type: "closed"; code?: number; status?: number; reason: string };

/** One socket's frames, ending with how it closed. */
function connectOnce(
	options: SubscribeOptions,
	since: number | undefined,
	heartbeatMs: number,
): AsyncIterable<Raw> {
	const url = new URL(options.hub + paths.events);
	url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
	if (since !== undefined) url.searchParams.set("since", String(since));

	const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${options.token}` } });
	// Closes the socket when the reader stops early, like wait after its match.
	const items = new Readable({
		objectMode: true,
		read() {},
		destroy(error, callback) {
			socket.terminate();
			callback(error);
		},
	});
	const push = (item: Raw) => items.push(item);
	let alive = true;
	const heartbeat = setInterval(() => {
		// No pong since the last ping: the socket is half-open, often after the Mac slept.
		if (!alive) return socket.terminate();
		alive = false;
		socket.send(ping);
	}, heartbeatMs);
	const abort = () => socket.terminate();
	options.signal?.addEventListener("abort", abort, { once: true });

	let status: number | undefined;
	socket.on("unexpected-response", (_request, response) => {
		status = response.statusCode;
		socket.terminate();
	});
	socket.on("message", (data) => {
		alive = true;
		const text = data.toString();
		if (text === pong) return;
		const frame = parseFrame(text);
		if (frame) push({ type: "frame", frame });
	});
	socket.on("error", () => undefined);
	socket.on("close", (code, reason) => {
		clearInterval(heartbeat);
		options.signal?.removeEventListener("abort", abort);
		push({
			type: "closed",
			...(status === undefined ? { code } : { status }),
			reason: reason.toString(),
		});
		items.push(null);
	});
	return items;
}

function fatalError(closed: Raw & { type: "closed" }, hub: string): CliError | undefined {
	if (closed.status === 401) {
		return new CliError("the hub refused this token", {
			fix: "Ask the hub's owner for a new token, then pass it with --token or RLY_TOKEN",
		});
	}
	if (closed.status === 404) {
		return new CliError(`no rly hub at ${hub}`, {
			fix: "Check --hub, RLY_HUB or the hub in config.json",
		});
	}
	if (closed.code === closeCodes.tokenRevoked) {
		return new CliError("this token was revoked", { fix: "Ask the hub's owner for a new one" });
	}
	return undefined;
}

function log(fields: Record<string, unknown>): void {
	createLogger({ client: fields }).emit();
}
