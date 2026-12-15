import type { EventSummary, SummaryFields } from "../events/summary.ts";

/** Events older than 7 days, or beyond the newest 5,000, are dropped. */
export const retention = { maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxEvents: 5000 };

export type Retention = typeof retention;

/** Durable Object SQLite caps one value at 2 MB. Bigger payloads keep their summary only. */
export const maxStoredPayloadBytes = 2_000_000;

type EventRow = {
	seq: number;
	delivery: string;
	kind: string;
	received_at: number;
	fields: string;
};

function toSummary(row: EventRow): EventSummary {
	const { kind: _kind, ...fields } = JSON.parse(row.fields) as SummaryFields;
	return {
		seq: row.seq,
		at: new Date(row.received_at).toISOString(),
		delivery: row.delivery,
		kind: row.kind,
		...fields,
	};
}

export function findDelivery(sql: SqlStorage, delivery: string): number | undefined {
	return sql
		.exec<{ seq: number }>("SELECT seq FROM events WHERE delivery = ?", delivery)
		.toArray()[0]?.seq;
}

export interface NewEvent {
	delivery: string;
	receivedAt: number;
	fields: SummaryFields;
	/** Gzipped payload, or null when it was too big to keep. */
	payload: ArrayBuffer | null;
}

export function insertEvent(sql: SqlStorage, event: NewEvent): EventSummary {
	const row = sql
		.exec<EventRow>(
			`INSERT INTO events (delivery, kind, received_at, fields, payload) VALUES (?, ?, ?, ?, ?)
			RETURNING seq, delivery, kind, received_at, fields`,
			event.delivery,
			event.fields.kind,
			event.receivedAt,
			JSON.stringify(event.fields),
			event.payload,
		)
		.one();
	return toSummary(row);
}

/** Events after `since`, oldest first. */
export function eventsAfter(sql: SqlStorage, since: number): EventSummary[] {
	return sql
		.exec<EventRow>(
			"SELECT seq, delivery, kind, received_at, fields FROM events WHERE seq > ? ORDER BY seq",
			since,
		)
		.toArray()
		.map(toSummary);
}

export interface Bounds {
	/** The newest seq ever assigned, 0 before the first event. */
	seq: number;
	/** The oldest seq still kept, `seq + 1` when nothing is kept. */
	oldest: number;
}

export function hubId(sql: SqlStorage): string {
	return sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'hub_id'").one().value;
}

export function bounds(sql: SqlStorage): Bounds {
	const seq = newestSeq(sql);
	const oldest = sql.exec<{ seq: number | null }>("SELECT MIN(seq) AS seq FROM events").one().seq;
	return { seq, oldest: oldest ?? seq + 1 };
}

function newestSeq(sql: SqlStorage): number {
	return (
		sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'events'").toArray()[0]
			?.seq ?? 0
	);
}

export function oldestReceivedAt(sql: SqlStorage): number | undefined {
	return (
		sql.exec<{ at: number | null }>("SELECT MIN(received_at) AS at FROM events").one().at ??
		undefined
	);
}

/**
 * Drops events past the newest `maxEvents`, given the newest seq. Seqs go out in order with none
 * skipped, so those are the seqs at or below `newest - maxEvents`: a primary key range that reads
 * only the rows it drops. Returns how many went.
 */
export function capEvents(sql: SqlStorage, newest: number, limits: Retention = retention): number {
	return sql
		.exec("DELETE FROM events WHERE seq <= ? RETURNING seq", newest - limits.maxEvents)
		.toArray().length;
}

/**
 * Drops what retention no longer keeps. Returns how many events went. Each delete walks an index,
 * so it reads about as many rows as it drops: Workers Free allows 5 million rows read a day.
 */
export function prune(sql: SqlStorage, now: number, limits: Retention = retention): number {
	const cutoff = now - limits.maxAgeMs;
	const expired = sql
		.exec("DELETE FROM events WHERE received_at < ? RETURNING seq", cutoff)
		.toArray().length;
	sql.exec("DELETE FROM branch_prs WHERE seen_at < ?", cutoff);
	sql.exec("DELETE FROM run_heads WHERE seen_at < ?", cutoff);
	return expired + capEvents(sql, newestSeq(sql), limits);
}

export interface StoredPayload {
	summary: EventSummary;
	/** Gzipped JSON, or null when it was too big to keep. */
	payload: ArrayBuffer | null;
}

export function storedPayload(sql: SqlStorage, seq: number): StoredPayload | undefined {
	const row = sql
		.exec<EventRow & { payload: ArrayBuffer | null }>(
			"SELECT seq, delivery, kind, received_at, fields, payload FROM events WHERE seq = ?",
			seq,
		)
		.toArray()[0];
	return row && { summary: toSummary(row), payload: row.payload };
}
