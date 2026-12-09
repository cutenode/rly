import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EventSummary } from "../events/summary.ts";
import type { Line, Resumed } from "./lines.ts";

/** Mirror files idle this long are deleted, like the hub's retention. */
export const maxIdleMs = 7 * 24 * 60 * 60 * 1000;
/** An all.jsonl this big moves to all.jsonl.1, replacing the last one. */
export const maxAllBytes = 50 * 1024 * 1024;

// Job-level events fire for every job on every push. Per-PR and per-branch files only
// get the failed ones, so a first failure shows before its run ends.
const jobKinds = new Set(["workflow_job", "check_run"]);
const failed = new Set(["failure", "timed_out", "startup_failure"]);

/**
 * The files one event goes to, relative to the events folder: `all.jsonl`,
 * `<owner>/<repo>/all.jsonl`, and that repo's `pr-<n>.jsonl` and `branch-<name>.jsonl`.
 * Branch names are URI-encoded, so `bnb/fix` is `branch-bnb%2Ffix.jsonl`.
 */
export function targets(event: EventSummary): string[] {
	const place = event.repo ?? event.org;
	if (place === undefined) return ["all.jsonl"];
	const files = ["all.jsonl", join(place, "all.jsonl")];
	if (event.repo === undefined) return files;
	const quiet = jobKinds.has(event.kind) && !failed.has(event.conclusion ?? "");
	if (quiet) return files;
	for (const pr of event.prs) files.push(join(event.repo, `pr-${pr}.jsonl`));
	if (event.branch !== undefined) {
		files.push(join(event.repo, `branch-${encodeURIComponent(event.branch)}.jsonl`));
	}
	return files;
}

export async function appendLine(dir: string, files: string[], line: Line): Promise<void> {
	const text = `${JSON.stringify(line)}\n`;
	for (const file of files) {
		const path = join(dir, file);
		await mkdir(dirname(path), { recursive: true });
		await appendFile(path, text);
	}
}

/**
 * Where a resumed line goes. Every all.jsonl gets it. When events may be gone, every
 * file does, so whoever watches a PR knows to reread its state.
 */
export async function resumedTargets(dir: string, resumed: Resumed): Promise<string[]> {
	const lost = resumed.reset === true || resumed.missed !== undefined;
	const files = await jsonlFiles(dir);
	const chosen = lost ? files : files.filter((file) => file.endsWith("all.jsonl"));
	return chosen.includes("all.jsonl") ? chosen : ["all.jsonl", ...chosen];
}

/** Deletes PR and branch files idle past the hub's retention, and rotates big all.jsonl files. */
export async function tidy(
	dir: string,
	now: number,
): Promise<{ deleted: number; rotated: number }> {
	let deleted = 0;
	let rotated = 0;
	for (const file of await jsonlFiles(dir)) {
		const path = join(dir, file);
		const info = await stat(path);
		if (file.endsWith("all.jsonl")) {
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

async function jsonlFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { recursive: true }).catch(() => []);
	return entries.filter((entry) => entry.endsWith(".jsonl")).toSorted();
}
