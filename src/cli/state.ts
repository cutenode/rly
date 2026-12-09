import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as v from "valibot";
import type { Dirs } from "./config.ts";
import { CliError } from "./errors.ts";

/** What a running mirror tells tail and wait, in `<state>/mirror.json`. */
const mirrorStateSchema = v.object({
	pid: v.number(),
	hub: v.string(),
	/** The events folder it writes. */
	dir: v.string(),
	/** The newest seq it has written. Restarts resume from here. */
	seq: v.optional(v.number()),
});

export type MirrorState = v.InferOutput<typeof mirrorStateSchema>;

const stateFile = (dirs: Dirs) => join(dirs.state, "mirror.json");
const lockFile = (dirs: Dirs) => join(dirs.state, "mirror.lock");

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

/** The mirror serving `hub` on this machine, if one is running. */
export async function runningMirror(dirs: Dirs, hub: string): Promise<MirrorState | undefined> {
	const state = await readMirrorState(dirs);
	const pid = await lockHolder(dirs);
	return state && state.hub === hub && pid === state.pid && isAlive(pid) ? state : undefined;
}

/** Takes the one-per-machine mirror lock. Returns the function that lets it go. */
export async function lockMirror(dirs: Dirs, pid: number): Promise<() => Promise<void>> {
	await mkdir(dirs.state, { recursive: true });
	const file = lockFile(dirs);
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const handle = await open(file, "wx");
			await handle.writeFile(String(pid));
			await handle.close();
			return () => rm(file, { force: true });
		} catch (error) {
			if (!isExists(error)) throw error;
			const holder = await lockHolder(dirs);
			if (holder !== undefined && isAlive(holder)) {
				throw new CliError(`a mirror is already running (pid ${holder})`, {
					why: "One mirror per machine keeps one connection to the hub",
					fix: "Use tail and wait, which read its files. Stop it first to start another",
				});
			}
			// The last mirror died without cleaning up.
			await rm(file, { force: true });
		}
	}
	throw new CliError(`couldn't take ${file}`);
}

async function lockHolder(dirs: Dirs): Promise<number | undefined> {
	try {
		const pid = Number(await readFile(lockFile(dirs), "utf8"));
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means it's alive but someone else's.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function isExists(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "EEXIST";
}
