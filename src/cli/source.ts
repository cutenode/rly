import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "evlog";
import { subscribe } from "./client.ts";
import type { Connection, Dirs } from "./config.ts";
import { follow } from "./follow.ts";
import { isResumed, parseLine, resumedLine, type Line } from "./lines.ts";
import type { Since } from "./options.ts";
import type { EventSummary } from "../events/summary.ts";
import { readMirrorState, runningMirror, type MirrorState } from "./state.ts";

export interface SourceOptions {
	connection: Connection;
	dirs: Dirs;
	since?: Since | undefined;
	signal?: AbortSignal | undefined;
	/** Passed to the hub client when there's no mirror. */
	heartbeatMs?: number;
	/** How often to check the mirror is still running while reading its files. */
	mirrorCheckMs?: number;
}

/**
 * Lines from this machine's mirror when one is running for this hub and token, so the
 * machine keeps one connection. Otherwise, or once the mirror stops, straight from the hub.
 */
export async function* lines(options: SourceOptions): AsyncGenerator<Line> {
	const mirror = await runningMirror(options.dirs, options.connection);
	const file = mirror && join(mirror.dir, "all.jsonl");
	const fromFiles = file ? await fileBacklog(file, options.since) : undefined;
	log({ mirror: mirror !== undefined, files: fromFiles !== undefined, since: options.since });
	if (!file || !fromFiles) {
		yield* fromHub(options);
		return;
	}

	// Lines can repeat after a mirror crash. Seqs only go up, so skip any seen already.
	let last = options.since && "seq" in options.since ? options.since.seq : 0;
	for (const event of fromFiles.backlog) {
		if (event.seq <= last) continue;
		last = event.seq;
		yield event;
	}
	const gone = new AbortController();
	const check = setInterval(() => {
		void runningMirror(options.dirs, options.connection).then((still) => {
			if (still?.dir !== mirror.dir) gone.abort();
		});
	}, options.mirrorCheckMs ?? 2000);
	try {
		const signal = AbortSignal.any([gone.signal, ...(options.signal ? [options.signal] : [])]);
		for await (const text of follow(file, fromFiles.offset, signal)) {
			const line = parseLine(text);
			if (!line) continue;
			if (isResumed(line)) {
				yield line;
			} else if (line.seq > last) {
				last = line.seq;
				yield line;
			}
		}
	} finally {
		clearInterval(check);
	}
	if (options.signal?.aborted) return;
	// The mirror stopped. Carry on from the hub where its files ended.
	const state = await readMirrorState(options.dirs);
	log({ mirrorGone: mirror.dir, resumeFrom: last });
	yield* fromHub({ ...options, since: { seq: Math.max(last, state?.seq ?? 0) } }, state);
}

/**
 * What the mirror's files already hold after `since`, and where to follow from.
 * Undefined when the files start too late to cover `since`.
 */
async function fileBacklog(
	file: string,
	since: Since | undefined,
): Promise<{ backlog: EventSummary[]; offset: number } | undefined> {
	const offset = await stat(file).then(
		(info) => info.size,
		() => 0,
	);
	if (since === undefined) return { backlog: [], offset };
	const text = (await readText(`${file}.1`)) + (await readText(file, offset));
	const events = text
		.split("\n")
		.map(parseLine)
		.filter((line): line is EventSummary => line !== undefined && !isResumed(line));
	const first = events[0];
	const covers =
		first !== undefined &&
		("seq" in since ? first.seq <= since.seq + 1 : Date.parse(first.at) <= since.atMs);
	if (!covers) return undefined;
	return { backlog: events.filter((event) => isAfter(event, since)), offset };
}

async function* fromHub(options: SourceOptions, mirror?: MirrorState): AsyncGenerator<Line> {
	let { since } = options;
	let connections = 0;
	for await (const item of subscribe({
		...options.connection,
		since: since === undefined ? undefined : "seq" in since ? since.seq : 0,
		hubId: mirror?.hubId,
		signal: options.signal,
		...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
	})) {
		// A reset hub numbers from 1 again, so the old cutoff would hide its events.
		if (item.reset) since = undefined;
		if (item.type === "event") {
			if (since === undefined || isAfter(item.event, since)) yield item.event;
			continue;
		}
		connections += 1;
		if ((connections > 1 || mirror) && item.resumedFrom !== undefined) {
			yield resumedLine({ ...item, resumedFrom: item.resumedFrom });
		}
	}
}

function isAfter(line: Line, since: Since): boolean {
	if (isResumed(line)) return true;
	return "seq" in since ? line.seq > since.seq : Date.parse(line.at) >= since.atMs;
}

/** The file as text, up to `bytes` when given. Missing files read as empty. */
async function readText(file: string, bytes?: number): Promise<string> {
	const buffer = await readFile(file).catch(() => Buffer.alloc(0));
	return buffer.subarray(0, bytes).toString("utf8");
}

function log(fields: Record<string, unknown>): void {
	createLogger({ source: fields }).emit();
}
