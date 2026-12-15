// File modes for tests. Windows has no owner, group and other bits, so mode checks skip there.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export const modesApply = process.platform !== "win32";

/** The permission bits of `path`, like 0o600. */
export async function modeOf(path: string): Promise<number> {
	return (await stat(path)).mode & 0o777;
}

/** The permission bits of `dir` (as ".") and of everything under it, by relative path. */
export async function modesUnder(dir: string): Promise<Record<string, number>> {
	const entries = [".", ...(await readdir(dir, { recursive: true }))];
	return Object.fromEntries(
		await Promise.all(entries.map(async (entry) => [entry, await modeOf(join(dir, entry))])),
	);
}
