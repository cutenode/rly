import { mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { EventSummary } from "../events/summary.ts";
import {
	appendLine,
	branchFile,
	maxAllBytes,
	maxIdleMs,
	resumedTargets,
	targets,
	tidy,
} from "./mirror.ts";

describe("targets", () => {
	it("should file a pull request event by repo, PR and branch", () => {
		expect(targets(event({ kind: "pull_request", prs: [874], branch: "bnb/fix" }))).toEqual([
			"all.jsonl",
			"cutenode/nodevu/all.jsonl",
			"cutenode/nodevu/pr-874.jsonl",
			"cutenode/nodevu/branch-bnb%2Ffix.jsonl",
		]);
	});

	it("should file a failed job by PR and branch, so it shows before the run ends", () => {
		// Arrange
		const failedJob = event({
			kind: "workflow_job",
			conclusion: "failure",
			prs: [874],
			branch: "bnb/fix",
		});

		// Act
		const files = targets(failedJob);

		// Assert
		expect(files).toContain("cutenode/nodevu/pr-874.jsonl");
		expect(files).toContain("cutenode/nodevu/branch-bnb%2Ffix.jsonl");
	});

	it("should keep queued and passing jobs out of PR and branch files", () => {
		// Arrange
		const queued = event({ kind: "workflow_job", status: "queued", prs: [874], branch: "main" });
		const passed = event({ kind: "check_run", conclusion: "success", prs: [874], branch: "main" });

		// Act
		const files = [targets(queued), targets(passed)];

		// Assert
		expect(files).toEqual([
			["all.jsonl", "cutenode/nodevu/all.jsonl"],
			["all.jsonl", "cutenode/nodevu/all.jsonl"],
		]);
	});

	it("should file org events under the org and the rest only in all.jsonl", () => {
		expect(targets(event({ repo: undefined, org: "cutenode" }))).toEqual([
			"all.jsonl",
			"cutenode/all.jsonl",
		]);
		expect(targets(event({ repo: undefined }))).toEqual(["all.jsonl"]);
	});

	it("should always write every event to all.jsonl", async () => {
		await fc.assert(
			fc.property(
				fc.record({
					kind: fc.constantFrom("pull_request", "workflow_job", "check_run", "push", "ping"),
					conclusion: fc.option(fc.constantFrom("failure", "success", "cancelled"), {
						nil: undefined,
					}),
					prs: fc.array(fc.integer({ min: 1 })),
					branch: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
				}),
				(fields) => {
					expect(targets(event(fields))?.[0]).toBe("all.jsonl");
				},
			),
		);
	});
});

describe("targets with names off the wire", () => {
	it("should refuse repos, orgs and PR numbers that aren't names", () => {
		// Arrange
		const hostile = [
			event({ repo: "../../etc" }),
			event({ repo: "cutenode/.." }),
			event({ repo: "/etc/passwd" }),
			event({ repo: undefined, org: "../etc" }),
			event({ prs: [-1] }),
			event({ prs: [1.5] }),
		];

		// Act
		const files = hostile.map(targets);

		// Assert
		expect(files).toEqual(hostile.map(() => undefined));
	});

	it("should keep a branch with slashes and dots in one file name", () => {
		// Act
		const files = targets(event({ branch: "a/../../b" }));

		// Assert
		expect(files).toContain("cutenode/nodevu/branch-a%2F..%2F..%2Fb.jsonl");
	});
});

describe("appendLine", () => {
	it("should write nothing when any path leaves the folder", async () => {
		// Arrange
		const root = await mkdtemp(join(tmpdir(), "rly-escape-"));
		const dir = join(root, "events");

		// Act
		const written = await appendLine(dir, ["all.jsonl", "../outside.jsonl"], event({}));

		// Assert
		expect(written).toBe(false);
		expect(await readdir(root)).toEqual([]);
	});

	it("should write branches whose encoded names are too long for a file", async () => {
		// Arrange
		const dir = await mkdtemp(join(tmpdir(), "rly-long-"));
		const branches = ["分支".repeat(40), "a".repeat(300)];

		// Act
		const written = await Promise.all(
			branches.map((branch) =>
				appendLine(dir, targets(event({ branch })) ?? [], event({ branch })),
			),
		);
		const names = branches.map((branch) => branchFile(branch));

		// Assert
		expect(written).toEqual([true, true]);
		expect(new Set(names).size).toBe(2);
		expect(names.every((name) => name.length <= 200)).toBe(true);
	});

	it("should keep every line inside the folder for any branch name", async () => {
		// Arrange
		const dir = await mkdtemp(join(tmpdir(), "rly-branches-"));

		await fc.assert(
			fc.asyncProperty(
				fc.string({ unit: "binary", minLength: 1, size: "large" }),
				async (branch) => {
					// Act
					const files = targets(event({ branch })) ?? [];
					const written = await appendLine(dir, files, event({ branch }));

					// Assert
					expect(written).toBe(true);
				},
			),
		);
	});
});

describe("tidy", () => {
	it("should delete idle PR and branch files and rotate a big all.jsonl", async () => {
		// Arrange
		const dir = await mkdtemp(join(tmpdir(), "rly-tidy-"));
		const now = Date.now();
		await mkdir(join(dir, "cutenode/nodevu"), { recursive: true });
		await writeFile(join(dir, "cutenode/nodevu/pr-1.jsonl"), "{}\n");
		await writeFile(join(dir, "cutenode/nodevu/pr-2.jsonl"), "{}\n");
		await writeFile(join(dir, "all.jsonl"), Buffer.alloc(maxAllBytes + 1, "\n"));
		const old = new Date(now - maxIdleMs - 1000);
		await utimes(join(dir, "cutenode/nodevu/pr-1.jsonl"), old, old);

		// Act
		const result = await tidy(dir, now);

		// Assert
		expect(result).toEqual({ deleted: 1, rotated: 1 });
		expect((await readdir(dir, { recursive: true })).toSorted()).toEqual([
			"all.jsonl.1",
			"cutenode",
			"cutenode/nodevu",
			"cutenode/nodevu/pr-2.jsonl",
		]);
		expect((await stat(join(dir, "all.jsonl.1"))).size).toBe(maxAllBytes + 1);
	});
});

describe("tidy after a crash", () => {
	it("should end a half-written last line so the next one doesn't join it", async () => {
		// Arrange
		const dir = await mkdtemp(join(tmpdir(), "rly-torn-"));
		await writeFile(join(dir, "all.jsonl"), '{"seq":1}\n{"seq":2,"at');

		// Act
		await tidy(dir, Date.now());
		await appendLine(dir, ["all.jsonl"], event({ seq: 3 }));

		// Assert
		const lines = (await readFile(join(dir, "all.jsonl"), "utf8")).split("\n");
		expect(JSON.parse(lines[2] ?? "")).toMatchObject({ seq: 3 });
	});
});

describe("resumedTargets", () => {
	it("should tell only all.jsonl files when nothing was lost, and every file when something was", async () => {
		// Arrange
		const dir = await mkdtemp(join(tmpdir(), "rly-resumed-"));
		await mkdir(join(dir, "cutenode/nodevu"), { recursive: true });
		for (const file of [
			"all.jsonl",
			"cutenode/nodevu/all.jsonl",
			"cutenode/nodevu/pr-874.jsonl",
			"cutenode/nodevu/branch-install.jsonl",
		]) {
			await writeFile(join(dir, file), "");
		}
		const base = { kind: "resumed", at: "", seq: 9, from: 5, replayed: 4 } as const;

		// Act
		const fine = await resumedTargets(dir, base);
		const lost = await resumedTargets(dir, { ...base, missed: { from: 6, to: 7 } });

		// Assert
		expect(fine).toEqual(["all.jsonl", "cutenode/nodevu/all.jsonl"]);
		expect(lost).toEqual([
			"all.jsonl",
			"cutenode/nodevu/all.jsonl",
			"cutenode/nodevu/branch-install.jsonl",
			"cutenode/nodevu/pr-874.jsonl",
		]);
	});

	it("should start all.jsonl when the folder is new", async () => {
		expect(
			await resumedTargets(join(tmpdir(), "rly-missing-folder"), {
				kind: "resumed",
				at: "",
				seq: 1,
				from: 0,
				replayed: 1,
			}),
		).toEqual(["all.jsonl"]);
	});
});

// Helpers

function event(fields: Partial<EventSummary>): EventSummary {
	return {
		seq: 1,
		at: "2026-12-09T15:00:00.000Z",
		delivery: "d",
		kind: "pull_request",
		repo: "cutenode/nodevu",
		prs: [],
		...fields,
	};
}
