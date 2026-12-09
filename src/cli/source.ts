import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "evlog";
import { subscribe } from "./client.ts";
import type { Connection, Dirs } from "./config.ts";
import { follow } from "./follow.ts";
import { isResumed, parseLine, resumedLine, type Line } from "./lines.ts";
import type { Since } from "./options.ts";
import { runningMirror } from "./state.ts";

export interface SourceOptions {
	connection: Connection;
	dirs: Dirs;
	since?: Since | undefined;
	signal?: AbortSignal | undefined;
	/** Passed to the hub client when there's no mirror. */
	heartbeatMs?: number;
}

/**
 * Lines from this machine's mirror when one is running for this hub, so the machine
 * keeps one connection. Otherwise straight from the hub.
 */
export async function* lines(options: SourceOptions): AsyncGenerator<Line> {
	const mirror = await runningMirror(options.dirs, options.connection.hub);
	const fromFiles = mirror
		? await fileBacklog(join(mirror.dir, "all.jsonl"), options.since)
		: undefined;
	createLogger({
		source: { mirror: mirror?.pid, files: fromFiles !== undefined, since: options.since },
	}).emit();
	if (mirror && fromFiles) {
		yield* fromFiles.backlog;
		for await (const text of follow(
			join(mirror.dir, "all.jsonl"),
			fromFiles.offset,
			options.signal,
		)) {
			const line = parseLine(text);
			if (line) yield line;
		}
		return;
	}
	yield* fromHub(options);
}

/**
 * What the mirror's files already hold after `since`, and where to follow from.
 * Undefined when the files start too late to cover `since`.
 */
async function fileBacklog(
	file: string,
	since: Since | undefined,
): Promise<{ backlog: Line[]; offset: number } | undefined> {
	const offset = await stat(file).then(
		(info) => info.size,
		() => 0,
	);
	if (since === undefined) return { backlog: [], offset };
	const text = (await readText(`${file}.1`)) + (await readText(file, offset));
	const events = text
		.split("\n")
		.map(parseLine)
		.filter((line): line is Line => line !== undefined && !isResumed(line));
	const first = events[0];
	const covers =
		first !== undefined &&
		("seq" in since ? first.seq <= since.seq + 1 : Date.parse(first.at) <= since.atMs);
	if (!covers) return undefined;
	return { backlog: events.filter((event) => isAfter(event, since)), offset };
}

async function* fromHub(options: SourceOptions): AsyncGenerator<Line> {
	const { since } = options;
	let connections = 0;
	for await (const item of subscribe({
		...options.connection,
		since: since === undefined ? undefined : "seq" in since ? since.seq : 0,
		signal: options.signal,
		...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
	})) {
		if (item.type === "event") {
			if (since === undefined || isAfter(item.event, since)) yield item.event;
			continue;
		}
		connections += 1;
		if (connections > 1 && item.resumedFrom !== undefined) {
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
