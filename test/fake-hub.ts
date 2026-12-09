// A stand-in hub for CLI tests: the same wire format as src/hub, with knobs for the
// failures the client has to survive. Hub behavior itself is tested against the real one.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { closeCodes, ping, pong, type HubFrame } from "../src/events/protocol.ts";
import type { EventSummary } from "../src/events/summary.ts";

export const goodToken = "rly_test";

export interface FakeHub {
	url: string;
	/** The `since` each connection asked for, or null for live only. */
	connections: (number | null)[];
	/** Stores an event and sends it to every socket. */
	push(fields?: Partial<EventSummary>): EventSummary;
	/** Drops every socket without a close handshake, like a network drop. */
	drop(): void;
	revoke(): void;
	/** Sends text that isn't a frame, as a newer or broken hub might. */
	sendRaw(text: string): void;
	/** Forget events below this seq, as retention would. */
	retainFrom(seq: number): void;
	/** Forget everything and start seqs over, as a new hub would. */
	reset(): void;
	answerPings: boolean;
	/** Pongs the client has read, counted when it answers the control ping sent after each one. */
	pongsRead: number;
	/** Every request it got, sockets included: method, path and Authorization header. */
	requests: { method: string; path: string; authorization?: string }[];
	close(): Promise<void>;
}

export async function startFakeHub(): Promise<FakeHub> {
	let events: EventSummary[] = [];
	let latest = 0;
	let instance = 1;
	const sockets = new Set<WebSocket>();
	const record = (request: IncomingMessage) =>
		hub.requests.push({
			method: request.method ?? "",
			path: request.url ?? "",
			...(request.headers.authorization && { authorization: request.headers.authorization }),
		});
	const server: Server = createServer((request, response) => {
		record(request);
		response.writeHead(404).end();
	});
	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (request, socket, head) => {
		record(request);
		const url = new URL(request.url ?? "/", "http://hub");
		if (url.pathname !== "/events") {
			socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
			return;
		}
		if (request.headers.authorization !== `Bearer ${goodToken}`) {
			socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
			return;
		}
		wss.handleUpgrade(request, socket, head, (ws) => {
			const sinceParam = url.searchParams.get("since");
			const since = sinceParam === null ? null : Number(sinceParam);
			hub.connections.push(since);
			sockets.add(ws);
			ws.on("close", () => sockets.delete(ws));
			ws.on("message", (data) => {
				if (data.toString() !== ping || !hub.answerPings) return;
				ws.send(pong);
				// ws reads frames in order, so the client answers this only after handling the pong.
				ws.ping();
			});
			ws.on("pong", () => (hub.pongsRead += 1));
			const theirHub = url.searchParams.get("hub");
			const reset =
				since !== null && ((theirHub !== null && theirHub !== `hub-${instance}`) || since > latest);
			const from = since === null ? latest : reset ? 0 : since;
			const backlog = events.filter((event) => event.seq > from);
			send(ws, {
				type: "hello",
				hub: `hub-${instance}`,
				seq: latest,
				oldest: events[0]?.seq ?? latest + 1,
				replay: backlog.length,
			});
			for (const event of backlog) send(ws, { type: "event", event });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	const hub: FakeHub = {
		url: `http://127.0.0.1:${port}`,
		connections: [],
		requests: [],
		answerPings: true,
		pongsRead: 0,
		push(fields = {}) {
			latest += 1;
			const event: EventSummary = {
				seq: latest,
				at: new Date().toISOString(),
				delivery: `delivery-${latest}`,
				kind: "pull_request",
				repo: "cutenode/nodevu",
				prs: [874],
				...fields,
			};
			events.push(event);
			for (const ws of sockets) send(ws, { type: "event", event });
			return event;
		},
		drop() {
			for (const ws of sockets) ws.terminate();
		},
		sendRaw(text) {
			for (const ws of sockets) ws.send(text);
		},
		revoke() {
			for (const ws of sockets) ws.close(closeCodes.tokenRevoked, "token revoked");
		},
		retainFrom(seq) {
			events = events.filter((event) => event.seq >= seq);
		},
		reset() {
			events = [];
			latest = 0;
			instance += 1;
		},
		async close() {
			for (const ws of sockets) ws.terminate();
			wss.close();
			await new Promise((resolve) => server.close(resolve));
		},
	};
	return hub;
}

function send(ws: WebSocket, frame: HubFrame): void {
	ws.send(JSON.stringify(frame));
}
