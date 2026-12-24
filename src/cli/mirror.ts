import { createHash } from "node:crypto";
import {
	appendFile,
	chmod,
	mkdir,
	open,
	readdir,
	rename,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { EventSummary } from "../events/summary.ts";
import type { Line, Resumed } from "./lines.ts";
import { appendPrivate, privateDirMode, privateFileMode } from "./private.ts";

/** Mirror files idle this long are deleted, like the hub's retention. */
export const maxIdleMs = 7 * 24 * 60 * 60 * 1000;
/** An all.jsonl this big moves to all.jsonl.1, replacing the last one. */
export const maxAllBytes = 50 * 1024 * 1024;
/** A mirror paused on a full disk waits for this much room before it writes again. */
export const minFreeBytes = 64 * 1024 * 1024;

/** What the mirror writes events with. Tests pass one that runs out of room. */
export interface Disk {
	append(path: string, text: string): Promise<void>;
	/** Bytes this user can still write on the file system holding `path`. */
	free(path: string): Promise<number>;
	/** How long a paused mirror waits between checks for room. */
	recheckMs: number;
}

export const disk: Disk = {
	append: appendPrivate,
	free: async (path) => {
		const { bavail, bsize } = await statfs(path);
		return bavail * bsize;
	},
	recheckMs: 30_000,
};

const diskFullCodes = new Set(["ENOSPC", "EDQUOT"]);
// SQLite's SQLITE_FULL, as node:sqlite reports it.
const sqliteFull = 13;

/** The write failed for lack of room, which frees up again, unlike a bad path or mode. */
export function isDiskFull(error: unknown): boolean {
	const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
	return diskFullCodes.has(code ?? "") || (code === "ERR_SQLITE_ERROR" && errcode === sqliteFull);
}

/** Resolves once `dir` has `minFreeBytes` free, or `signal` aborts. */
export async function waitForRoom(dir: string, signal: AbortSignal, using = disk): Promise<void> {
	while (!signal.aborted && (await using.free(dir)) < minFreeBytes) {
		await sleep(using.recheckMs, undefined, { signal }).catch(() => undefined);
	}
}

// Job-level events fire for every job on every push. Per-PR and per-branch files only
// get the failed ones, so a first failure shows before its run ends.
const jobKinds = new Set(["workflow_job", "check_run"]);
const failed = new Set(["failure", "timed_out", "startup_failure"]);

// Repo and org names and PR numbers come off the wire, so a broken or hostile hub could
// otherwise name paths outside the events folder. GitHub's own rules are narrower than these.
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const orgPattern = /^[A-Za-z0-9-]+$/;

function isSafeRepo(repo: string): boolean {
	return repoPattern.test(repo) && repo.split("/").every((part) => part !== "." && part !== "..");
}

/**
 * The files one event goes to, relative to the events folder: `all.jsonl`,
 * `<owner>/<repo>/all.jsonl`, and that repo's `pr-<n>.jsonl` and `branch-<name>.jsonl`.
 * Branch names are URI-encoded into one file name, so `bnb/fix` is `branch-bnb%2Ffix.jsonl`.
 * Names too long for a file keep a prefix and a hash.
 * Undefined when the event names a repo, org or PR that can't be a path.
 */
export function targets(event: EventSummary): string[] | undefined {
	if (event.repo !== undefined && !isSafeRepo(event.repo)) return undefined;
	if (event.repo === undefined && event.org !== undefined && !orgPattern.test(event.org)) {
		return undefined;
	}
	if (!event.prs.every((pr) => Number.isSafeInteger(pr) && pr > 0)) return undefined;
	const place = event.repo ?? event.org;
	if (place === undefined) return ["all.jsonl"];
	const files = ["all.jsonl", join(place, "all.jsonl")];
	if (event.repo === undefined) return files;
	const quiet = jobKinds.has(event.kind) && !failed.has(event.conclusion ?? "");
	if (quiet) return files;
	for (const pr of event.prs) files.push(join(event.repo, `pr-${pr}.jsonl`));
	if (event.branch !== undefined) {
		files.push(join(event.repo, branchFile(event.branch)));
	}
	return files;
}

/** Most file systems cap a name at 255 bytes. Longer branches keep a prefix and a hash. */
const maxNameBytes = 200;

export function branchFile(branch: string): string {
	const encoded = encodeURIComponent(branch);
	const name = `branch-${encoded}.jsonl`;
	if (name.length <= maxNameBytes) return name;
	const hash = createHash("sha256").update(branch).digest("hex").slice(0, 16);
	const prefix = encoded.slice(0, 120).replace(/%[\dA-F]?$/, "");
	return `branch-${prefix}-${hash}.jsonl`;
}

function isAllFile(file: string): boolean {
	return basename(file) === "all.jsonl";
}

/**
 * Appends one line to each file. Writes nothing and returns false when any path would
 * land outside `dir`, whatever `files` says.
 */
export async function appendLine(
	dir: string,
	files: string[],
	line: Line,
	using = disk,
): Promise<boolean> {
	const root = resolve(dir);
	const paths = files.map((file) => resolve(root, file));
	if (!paths.every((path) => path.startsWith(root + sep))) return false;
	const text = `${JSON.stringify(line)}\n`;
	for (const path of paths) {
		await mkdir(dirname(path), { recursive: true, mode: privateDirMode });
		await using.append(path, text);
	}
	return true;
}

/**
 * Where a resumed line goes. Every all.jsonl gets it. When events may be gone, every
 * file does, so whoever watches a PR knows to reread its state.
 */
export async function resumedTargets(dir: string, resumed: Resumed): Promise<string[]> {
	const lost = resumed.reset === true || resumed.missed !== undefined;
	const files = await jsonlFiles(dir);
	const chosen = lost ? files : files.filter(isAllFile);
	return chosen.includes("all.jsonl") ? chosen : ["all.jsonl", ...chosen];
}

/**
 * Deletes PR and branch files idle past the hub's retention, rotates big all.jsonl files,
 * and ends a line a crash left half-written, so the next line doesn't join it. Files from
 * before rly made them private are tightened first, so a rotated one stays private too.
 */
export async function tidy(
	dir: string,
	now: number,
): Promise<{ deleted: number; rotated: number }> {
	let deleted = 0;
	let rotated = 0;
	for (const file of await jsonlFiles(dir)) {
		const path = join(dir, file);
		await chmod(path, privateFileMode);
		const info = await stat(path);
		await endLastLine(path, info.size);
		if (isAllFile(file)) {
			if (info.size <= maxAllBytes) continue;
			await rename(path, `${path}.1`);
			rotated += 1;
		} else if (now - info.mtimeMs > maxIdleMs) {
			await rm(path);
			deleted += 1;
		}
	}
	return { deleted, rotated };
}

async function endLastLine(path: string, size: number): Promise<void> {
	if (size === 0) return;
	const handle = await open(path, "r");
	const { buffer } = await handle.read({ position: size - 1, length: 1, buffer: Buffer.alloc(1) });
	await handle.close();
	if (buffer.toString() !== "\n") await appendFile(path, "\n");
}

async function jsonlFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { recursive: true }).catch(() => []);
	return entries.filter((entry) => entry.endsWith(".jsonl")).toSorted();
}
