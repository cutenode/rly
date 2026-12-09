import { DurableObject } from "cloudflare:workers";
import { createLogger } from "evlog";
import { inScope } from "../events/filter.ts";
import { closeCodes, ping, pong, type HubFrame } from "../events/protocol.ts";
import { summarize } from "../events/summarize.ts";
import type { EventSummary } from "../events/summary.ts";
import {
	bounds,
	eventsAfter,
	findDelivery,
	insertEvent,
	learnBranch,
	maxStoredPayloadBytes,
	migrate,
	oldestReceivedAt,
	prsForBranch,
	prune,
	retention,
	storedPayload,
} from "./store.ts";
import {
	bearer,
	deleteToken,
	findToken,
	hashToken,
	listTokens,
	newToken,
	saveToken,
	touchToken,
	type TokenInfo,
	type TokenScope,
} from "./tokens.ts";

export type IngestResult =
	| { ok: true; seq: number; duplicate: boolean; delivered: number; payloadKept: boolean }
	| { ok: false; reason: "invalid-json" };

/** One hub per Worker: the single ordered event log, the tokens, and every client socket. */
export class RlyHub extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		void ctx.blockConcurrencyWhile(async () => migrate(ctx.storage.sql));
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping, pong));
	}

	/** Stores a delivery with the next seq, then sends its summary to every socket allowed to see it. */
	async ingest(kind: string, delivery: string, body: string): Promise<IngestResult> {
		let payload: unknown;
		try {
			payload = JSON.parse(body);
		} catch {
			return { ok: false, reason: "invalid-json" };
		}
		// Compress before touching storage: no await may sit between the duplicate check and the insert.
		const compressed = await gzip(body);
		const sql = this.ctx.storage.sql;
		const existing = findDelivery(sql, delivery);
		if (existing !== undefined) {
			return { ok: true, seq: existing, duplicate: true, delivered: 0, payloadKept: true };
		}
		const now = Date.now();
		const fields = summarize(kind, payload);
		learnBranch(sql, fields, defaultBranchOf(payload), now);
		if (fields.prs.length === 0 && fields.repo !== undefined && fields.branch !== undefined) {
			fields.prs = prsForBranch(sql, fields.repo, fields.branch);
		}
		const payloadKept = compressed.byteLength <= maxStoredPayloadBytes;
		const event = insertEvent(sql, {
			delivery,
			receivedAt: now,
			fields,
			payload: payloadKept ? compressed : null,
		});
		prune(sql, now);
		const delivered = this.fanOut(event);
		await this.scheduleExpiry();
		return { ok: true, seq: event.seq, duplicate: false, delivered, payloadKept };
	}

	/** Upgrades `GET /events?since=<seq>` to a hibernatable socket for one token. */
	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return Response.json({ error: "expected a WebSocket upgrade" }, { status: 426 });
		}
		const scope = await this.authenticate(request);
		if (!scope) return Response.json({ error: "unknown or revoked token" }, { status: 401 });
		const sinceParam = new URL(request.url).searchParams.get("since");
		const since = sinceParam === null ? undefined : Number(sinceParam);
		if (since !== undefined && !(Number.isSafeInteger(since) && since >= 0)) {
			return Response.json({ error: "since must be a seq, 0 or more" }, { status: 400 });
		}

		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server, [tokenTag(scope.name)]);
		server.serializeAttachment(scope);
		touchToken(this.ctx.storage.sql, scope.name, Date.now());

		const { seq, oldest } = bounds(this.ctx.storage.sql);
		// Without since a client only wants live events. A since past the newest seq means the hub was reset.
		const backlog =
			since === undefined
				? []
				: eventsAfter(this.ctx.storage.sql, since > seq ? 0 : since).filter((event) =>
						inScope(scope.repos, event),
					);
		send(server, { type: "hello", seq, oldest, replay: backlog.length });
		for (const event of backlog) send(server, { type: "event", event });
		log({ socket: { token: scope.name, since, seq, oldest, replay: backlog.length } });
		return new Response(null, { status: 101, webSocket: client });
	}

	/** The full payload of one event, if the token may see it. */
	async payload(token: string | undefined, seq: number): Promise<Response> {
		const scope = token === undefined ? undefined : await this.authenticateToken(token);
		if (!scope) return Response.json({ error: "unknown or revoked token" }, { status: 401 });
		const stored = storedPayload(this.ctx.storage.sql, seq);
		if (!stored || !inScope(scope.repos, stored.summary)) {
			return Response.json(
				{
					error: `no event ${seq}`,
					why: "It never existed, retention dropped it, or this token can't see its repo",
				},
				{ status: 404 },
			);
		}
		if (stored.payload === null) {
			return Response.json(
				{ error: `event ${seq} was too big to keep`, why: "Only its summary was stored" },
				{ status: 410 },
			);
		}
		return new Response(gunzip(stored.payload), {
			headers: {
				"Content-Type": "application/json",
				"X-GitHub-Event": stored.summary.kind,
				"X-GitHub-Delivery": stored.summary.delivery,
			},
		});
	}

	/** Creates a token, or rotates it: the old value stops working and its sockets close. */
	async putToken(scope: TokenScope): Promise<TokenScope & { token: string }> {
		const token = newToken();
		saveToken(this.ctx.storage.sql, scope, await hashToken(token), Date.now());
		this.closeSockets(scope.name);
		return { ...scope, token };
	}

	removeToken(name: string): boolean {
		const removed = deleteToken(this.ctx.storage.sql, name);
		this.closeSockets(name);
		return removed;
	}

	tokens(): TokenInfo[] {
		return listTokens(this.ctx.storage.sql);
	}

	override async alarm(): Promise<void> {
		const dropped = prune(this.ctx.storage.sql, Date.now());
		log({ retention: { dropped } });
		await this.scheduleExpiry();
	}

	private fanOut(event: EventSummary): number {
		let delivered = 0;
		for (const socket of this.ctx.getWebSockets()) {
			const scope = socket.deserializeAttachment() as TokenScope;
			if (!inScope(scope.repos, event)) continue;
			try {
				send(socket, { type: "event", event });
				delivered += 1;
			} catch (error) {
				// A socket closing mid-send is normal. Its client resumes from its last seq.
				log({ socket: { token: scope.name, sendFailed: String(error) } });
			}
		}
		return delivered;
	}

	private closeSockets(name: string): void {
		for (const socket of this.ctx.getWebSockets(tokenTag(name))) {
			socket.close(closeCodes.tokenRevoked, "token revoked");
		}
	}

	private async scheduleExpiry(): Promise<void> {
		const oldest = oldestReceivedAt(this.ctx.storage.sql);
		if (oldest === undefined) return;
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(oldest + retention.maxAgeMs);
		}
	}

	private async authenticate(request: Request): Promise<TokenScope | undefined> {
		const token = bearer(request);
		return token === undefined ? undefined : this.authenticateToken(token);
	}

	private async authenticateToken(token: string): Promise<TokenScope | undefined> {
		return findToken(this.ctx.storage.sql, await hashToken(token));
	}
}

function tokenTag(name: string): string {
	return `token:${name}`;
}

function send(socket: WebSocket, frame: HubFrame): void {
	socket.send(JSON.stringify(frame));
}

function log(fields: Record<string, unknown>): void {
	createLogger({ hub: fields }).emit();
}

function defaultBranchOf(payload: unknown): string | undefined {
	return (payload as { repository?: { default_branch?: string } }).repository?.default_branch;
}

async function gzip(text: string): Promise<ArrayBuffer> {
	const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
	return new Response(stream).arrayBuffer();
}

function gunzip(data: ArrayBuffer): ReadableStream<Uint8Array> {
	return new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
}
