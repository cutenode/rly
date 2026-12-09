// Helpers for hub tests. They run inside workerd, against the Worker's own default export.
import { sign } from "@octokit/webhooks-methods";
import { exports } from "cloudflare:workers";
import { paths, parseFrame, type HubFrame } from "../src/events/protocol.ts";
import type { EventSummary } from "../src/events/summary.ts";
import type { Fixture } from "./fixtures/github.ts";

/** Matches the bindings in vitest.config.ts. */
export const webhookSecret = "test-webhook-secret";
export const adminToken = "test-admin-token";

const origin = "https://hub.test";

export function hubFetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(origin + path, init));
}

let deliveries = 0;

/** A fixture as GitHub would post it, optionally moved to another repo. */
export async function deliver(
	fixture: Fixture,
	options: { repo?: string; delivery?: string; secret?: string } = {},
): Promise<Response> {
	const payload =
		options.repo === undefined
			? fixture.payload
			: {
					...fixture.payload,
					repository: { ...asRecord(fixture.payload.repository), full_name: options.repo },
				};
	const body = JSON.stringify(payload);
	deliveries += 1;
	return hubFetch(paths.webhook, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-GitHub-Event": fixture.kind,
			"X-GitHub-Delivery": options.delivery ?? `delivery-${deliveries}`,
			"X-Hub-Signature-256": await sign(options.secret ?? webhookSecret, body),
		},
		body,
	});
}

/** Delivers and returns the seq the hub assigned. */
export async function deliverSeq(
	fixture: Fixture,
	options?: { repo?: string; delivery?: string },
): Promise<number> {
	const response = await deliver(fixture, options);
	const { seq } = await response.json<{ seq: number }>();
	return seq;
}

export async function issueToken(name: string, repos: string[]): Promise<string> {
	const response = await hubFetch(`${paths.tokens}/${name}`, {
		method: "PUT",
		headers: { Authorization: `Bearer ${adminToken}` },
		body: JSON.stringify({ repos }),
	});
	const { token } = await response.json<{ token: string }>();
	return token;
}

export interface Stream {
	socket: WebSocket;
	next(): Promise<HubFrame>;
	/** Resolves with the close code. */
	closed: Promise<number>;
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Opens the event stream through the Worker, or straight to one hub with `via`. */
export async function connect(
	token: string,
	since?: number,
	via: Fetch = hubFetch,
): Promise<Stream> {
	const query = since === undefined ? "" : `?since=${since}`;
	const response = await via(paths.events + query, {
		headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
	});
	const socket = response.webSocket;
	if (!socket) throw new Error(`no socket: ${response.status} ${await response.text()}`);
	socket.accept();
	const frames: HubFrame[] = [];
	const waiters: ((frame: HubFrame) => void)[] = [];
	socket.addEventListener("message", ({ data }) => {
		const frame = typeof data === "string" ? parseFrame(data) : undefined;
		if (!frame) return;
		const waiter = waiters.shift();
		if (waiter) waiter(frame);
		else frames.push(frame);
	});
	const closed = new Promise<number>((resolve) => {
		socket.addEventListener("close", ({ code }) => resolve(code));
	});
	return {
		socket,
		closed,
		next: () => {
			const frame = frames.shift();
			return frame ? Promise.resolve(frame) : new Promise((resolve) => waiters.push(resolve));
		},
	};
}

/** Reads the hello frame and the backlog after it. */
export async function readBacklog(
	stream: Stream,
): Promise<{ hello: HubFrame & { type: "hello" }; events: EventSummary[]; seqs: number[] }> {
	const hello = await stream.next();
	if (hello.type !== "hello") throw new Error(`expected hello, got ${hello.type}`);
	const events: EventSummary[] = [];
	for (let i = 0; i < hello.replay; i += 1) events.push(await nextEvent(stream));
	return { hello, events, seqs: events.map((event) => event.seq) };
}

export async function nextEvent(stream: Stream): Promise<EventSummary> {
	const frame = await stream.next();
	if (frame.type !== "event") throw new Error(`expected an event, got ${frame.type}`);
	return frame.event;
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
