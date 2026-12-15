import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { createLogger } from "evlog";
import { WebSocket } from "ws";
import { closeCodes, parseFrame, paths, ping, pong, type HubFrame } from "../events/protocol.ts";
import type { EventSummary } from "../events/summary.ts";
import { checkHubFix, joinCommand, type Connection } from "./config.ts";
import { CliError } from "./errors.ts";

export interface SubscribeOptions extends Connection {
	/** Replay events after this seq first. Leave it out for live events only. */
	since?: number | undefined;
	/** The hub instance `since` came from. A different one means the hub was reset. */
	hubId?: string | undefined;
	signal?: AbortSignal | undefined;
	/** How often to check the socket is alive. A ping unanswered for one interval drops it. */
	heartbeatMs?: number;
	/** The longest wait between reconnects. */
	maxBackoffMs?: number;
}

/** Sent once per connection, after its backlog. */
export interface Ready {
	type: "ready";
	/** The hub instance. Seqs only compare within one. */
	hubId: string;
	/** The newest seq the hub holds. */
	seq: number;
	replayed: number;
	/** The seq this connection resumed from, if it resumed. */
	resumedFrom?: number;
	/** How long the client was disconnected before this connection. */
	downMs?: number;
	/** Seqs retention dropped before this client read them. */
	missed?: { from: number; to: number };
	/** The hub was reset since the cursor was saved, and the client got all it has. */
	reset?: boolean;
}

/** `reset` marks events from a hub found reset on this connection: their seqs start over. */
export type Item = { type: "event"; event: EventSummary; reset?: true } | Ready;

/**
 * Streams events from a hub, reconnecting with backoff and resuming from the last seq
 * it saw, so a dropped socket, a sleeping laptop or an evicted hub loses nothing.
 * Throws a CliError when the hub refuses the token or isn't a hub.
 */
export async function* subscribe(options: SubscribeOptions): AsyncGenerator<Item> {
	const { signal, heartbeatMs = 30_000, maxBackoffMs = 30_000 } = options;
	let cursor = options.since;
	let hubId = options.hubId;
	let attempt = 0;
	let downSince: number | undefined;
	for (;;) {
		if (signal?.aborted) return;
		const resumedFrom = cursor;
		let remaining = 0;
		let ready: Ready | undefined;
		let reset = false;
		for await (const item of connectOnce(options, cursor, hubId, heartbeatMs)) {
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
				ready = readyFor(frame, resumedFrom, hubId, downSince);
				downSince = undefined;
				hubId = frame.hub;
				// A live-only start resumes from here next time.
				cursor ??= frame.seq;
				reset = ready.reset === true;
				if (reset) cursor = 0;
				log({ connected: { ...ready, hub: options.hub } });
			} else {
				cursor = Math.max(cursor ?? 0, frame.event.seq);
				yield { type: "event", event: frame.event, ...(reset ? { reset: true as const } : {}) };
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
	knownHub: string | undefined,
	downSince: number | undefined,
): Ready {
	const ready: Ready = { type: "ready", hubId: hello.hub, seq: hello.seq, replayed: hello.replay };
	if (downSince !== undefined) ready.downMs = Date.now() - downSince;
	if (resumedFrom === undefined) return ready;
	ready.resumedFrom = resumedFrom;
	const otherHub = knownHub !== undefined && knownHub !== hello.hub;
	if (otherHub || resumedFrom > hello.seq) ready.reset = true;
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
	hubId: string | undefined,
	heartbeatMs: number,
): AsyncIterable<Raw> {
	const url = new URL(options.hub + paths.events);
	url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
	if (since !== undefined) url.searchParams.set("since", String(since));
	if (since !== undefined && hubId !== undefined) url.searchParams.set("hub", hubId);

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
		// Nothing heard for a whole interval: the socket is half-open, often after the Mac
		// slept, or the handshake hangs. Either way, drop it and reconnect.
		if (!alive) return socket.terminate();
		alive = false;
		if (socket.readyState === WebSocket.OPEN) socket.send(ping);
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
		else log({ unknownFrame: text.slice(0, 200) });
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

/**
 * The hub turned the token away: it's unknown, revoked or was rotated. Unlike a dropped
 * socket or a hub that's slow to answer, another try won't help.
 */
export class TokenRefused extends CliError {
	readonly hub: string;

	constructor(hub: string, why?: string) {
		super("the hub refused this token", {
			...(why && { why }),
			fix: `Ask the hub's owner for a new token, then run \`${joinCommand(hub)}\``,
		});
		this.hub = hub;
	}

	/** On the machine that owns the hub, setup replaces a refused token itself. */
	forOwner(): CliError {
		return new CliError(this.message, {
			...(this.why && { why: this.why }),
			fix: "Run `rly setup --yes`",
		});
	}
}

function fatalError(closed: Raw & { type: "closed" }, hub: string): CliError | undefined {
	const revoked = closed.code === closeCodes.tokenRevoked;
	if (closed.status === 401 || revoked)
		return new TokenRefused(hub, revoked ? "It was revoked" : undefined);
	if (closed.status === 404) return new CliError(`no rly hub at ${hub}`, { fix: checkHubFix });
	return undefined;
}

function log(fields: Record<string, unknown>): void {
	createLogger({ client: fields }).emit();
}

/**
 * Connects once to check a hub and token, and returns what the hub said hello with.
 * Throws the hub's refusal, or a CliError when nothing answers within `timeoutMs`.
 */
export async function checkConnection(
	connection: Connection,
	signal: AbortSignal,
	timeoutMs: number,
): Promise<Ready> {
	const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	for await (const item of subscribe({ ...connection, signal: stop })) {
		if (item.type === "ready") return item;
	}
	throw new CliError(`couldn't reach ${connection.hub}`, { fix: checkHubFix });
}
