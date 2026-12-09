import * as v from "valibot";
import { eventSummarySchema } from "../events/protocol.ts";
import type { EventSummary } from "../events/summary.ts";
import type { Ready } from "./client.ts";

/**
 * Written by rly, not GitHub, when a connection resumes after a drop or a restart.
 * When `missed` or `reset` is set, events may be gone: reread the state you care about.
 */
export interface Resumed {
	kind: "resumed";
	at: string;
	/** The newest seq on the hub. */
	seq: number;
	/** The seq the connection resumed from. */
	from: number;
	replayed: number;
	downMs?: number;
	missed?: { from: number; to: number };
	reset?: boolean;
}

/** One line of `tail --json`, and of every file mirror writes. */
export type Line = EventSummary | Resumed;

export function isResumed(line: Line): line is Resumed {
	return !("delivery" in line);
}

export function resumedLine(ready: Ready & { resumedFrom: number }, now = new Date()): Resumed {
	return {
		kind: "resumed",
		at: now.toISOString(),
		seq: ready.seq,
		from: ready.resumedFrom,
		replayed: ready.replayed,
		...(ready.downMs === undefined ? {} : { downMs: ready.downMs }),
		...(ready.missed ? { missed: ready.missed } : {}),
		...(ready.reset ? { reset: true } : {}),
	};
}

const resumedSchema: v.GenericSchema<Resumed> = v.object({
	kind: v.literal("resumed"),
	at: v.string(),
	seq: v.number(),
	from: v.number(),
	replayed: v.number(),
	downMs: v.optional(v.number()),
	missed: v.optional(v.object({ from: v.number(), to: v.number() })),
	reset: v.optional(v.boolean()),
});

const lineSchema = v.union([resumedSchema, eventSummarySchema]);

export function parseLine(text: string): Line | undefined {
	try {
		const parsed = v.safeParse(lineSchema, JSON.parse(text));
		return parsed.success ? parsed.output : undefined;
	} catch {
		return undefined;
	}
}
