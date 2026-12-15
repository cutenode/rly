import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { check, lock } from "proper-lockfile";
import * as v from "valibot";
import type { Connection, Dirs } from "./config.ts";
import { CliError } from "./errors.ts";

/** What a running mirror tells tail and wait, in `<state>/mirror.json`. */
const mirrorStateSchema = v.object({
	hub: v.string(),
	/** SHA-256 of the mirror's token, so tail and wait only use files their own token could see. */
	tokenHash: v.string(),
	/** The events folder it writes, absolute. */
	dir: v.string(),
	/** The newest seq it has written. Restarts resume from here. */
	seq: v.optional(v.number()),
	/** The hub instance that seq belongs to. A different one means the hub was reset. */
	hubId: v.optional(v.string()),
});

export type MirrorState = v.InferOutput<typeof mirrorStateSchema>;

const stateFile = (dirs: Dirs) => join(dirs.state, "mirror.json");

// proper-lockfile keeps the lock fresh while the mirror runs. One left by a mirror that
// died goes stale after `stale` ms, whatever happened to its pid since.
const lockOptions = (dirs: Dirs) => ({
	realpath: false,
	lockfilePath: join(dirs.state, "mirror.lock"),
	stale: 10_000,
});

export function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export async function readMirrorState(dirs: Dirs): Promise<MirrorState | undefined> {
	try {
		const parsed = v.safeParse(
			mirrorStateSchema,
			JSON.parse(await readFile(stateFile(dirs), "utf8")),
		);
		return parsed.success ? parsed.output : undefined;
	} catch {
		return undefined;
	}
}

/** Written to a temp file and renamed, so readers never see half of it. */
export async function writeMirrorState(dirs: Dirs, state: MirrorState): Promise<void> {
	const file = stateFile(dirs);
	await writeFile(`${file}.tmp`, JSON.stringify(state));
	await rename(`${file}.tmp`, file);
}

/** The mirror serving this hub and token on this machine, if one is running. */
export async function runningMirror(
	dirs: Dirs,
	connection: Connection,
): Promise<MirrorState | undefined> {
	const state = await readMirrorState(dirs);
	if (!state || state.hub !== connection.hub || state.tokenHash !== hashToken(connection.token)) {
		return undefined;
	}
	const locked = await check(dirs.state, lockOptions(dirs)).catch(() => false);
	return locked ? state : undefined;
}

/**
 * Takes the one-per-machine mirror lock. Returns the function that lets it go.
 * `onLost` runs if the lock is taken from under it, as after a long sleep.
 */
export async function lockMirror(
	dirs: Dirs,
	onLost: (error: Error) => void,
): Promise<() => Promise<void>> {
	await mkdir(dirs.state, { recursive: true });
	try {
		return await lock(dirs.state, { ...lockOptions(dirs), update: 2_000, onCompromised: onLost });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
		throw new CliError("a mirror is already running", {
			why: "One mirror per machine keeps one connection to the hub",
			fix: "`rly tail` and `rly wait` already read its files. To restart it, stop it first",
		});
	}
}
