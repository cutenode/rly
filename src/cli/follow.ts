import { open, stat, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Yields each line appended to `file` after `offset`, like `tail -F`: it waits for the
 * file to appear and follows it to a new file when mirror rotates it.
 */
export async function* follow(
	file: string,
	offset: number,
	signal?: AbortSignal,
	pollMs = 200,
): AsyncGenerator<string> {
	let handle: FileHandle | undefined;
	let position = offset;
	let partial = "";
	// Keeps a character split across two reads whole.
	let decoder = new StringDecoder("utf8");
	try {
		for (;;) {
			if (signal?.aborted) return;
			if (!handle) {
				handle = await open(file, "r").catch(() => undefined);
				// Shorter than where we were: it was rotated before we opened it. Start it over.
				if (handle && (await handle.stat()).size < position) position = 0;
			}
			if (handle) {
				const { bytesRead, buffer } = await handle.read({ position, buffer: Buffer.alloc(65_536) });
				if (bytesRead > 0) {
					position += bytesRead;
					const lines = (partial + decoder.write(buffer.subarray(0, bytesRead))).split("\n");
					partial = lines.pop() ?? "";
					yield* lines.filter(Boolean);
					continue;
				}
				if (await rotated(file, handle)) {
					await handle.close();
					handle = undefined;
					position = 0;
					partial = "";
					decoder = new StringDecoder("utf8");
					continue;
				}
			}
			await sleep(pollMs, undefined, { signal }).catch(() => undefined);
		}
	} finally {
		await handle?.close();
	}
}

async function rotated(file: string, handle: FileHandle): Promise<boolean> {
	const [current, opened] = await Promise.all([stat(file).catch(() => undefined), handle.stat()]);
	return current !== undefined && current.ino !== opened.ino;
}
