import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EventSummary } from "../../events/summary.ts";
import { backfill } from "./backfill.ts";
import { defineStoreMigration, migrate, openStore } from "./db.ts";
import { fold, keepChecksMs, keepClosedMs, prune } from "./fold.ts";
import { getPr, listPrs } from "./query.ts";
import { setLink } from "./links.ts";
import { migrations } from "./migrations/index.ts";
import { formatPr } from "./format.ts";
import { react } from "./reactions.ts";
import { makeExec } from "../proc.ts";

let db: DatabaseSync;
let state: string;

beforeEach(async () => {
	state = await mkdtemp(join(tmpdir(), "rly-store-"));
	db = await openStore({ config: join(state, "config"), state });
});

afterEach(() => {
	db.close();
});

let seq = 0;

/** A summary as the hub sends it, a second after the last one. */
function event(fields: Partial<EventSummary>): EventSummary {
	seq += 1;
	return {
		seq,
		at: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(),
		delivery: `d${seq}`,
		kind: "pull_request",
		repo: "cutenode/nodevu",
		prs: [874],
		...fields,
	};
}

function opened(fields: Partial<EventSummary> = {}): EventSummary {
	return event({
		action: "opened",
		name: "fix the thing",
		author: "bnb",
		branch: "bnb/fix",
		base: "main",
		sha: "aaa",
		status: "open",
		url: "https://github.com/cutenode/nodevu/pull/874",
		...fields,
	});
}

describe("pull requests", () => {
	it("should keep what the last event said, and report each state change once", () => {
		// Arrange
		const open = opened();
		const merged = event({ action: "closed", status: "merged", sha: "bbb", name: "fix it" });

		// Act
		const transitions = [open, merged, merged].map((each) => fold(db, each));

		// Assert
		expect(transitions).toEqual([
			{ repo: "cutenode/nodevu", number: 874, from: null, to: "open" },
			{ repo: "cutenode/nodevu", number: 874, from: "open", to: "merged" },
			undefined,
		]);
		expect(getPr(db, "cutenode/nodevu", 874)).toMatchObject({
			title: "fix it",
			author: "bnb",
			branch: "bnb/fix",
			base: "main",
			head: "bbb",
			fork: false,
			state: "merged",
			mergedAt: merged.at,
			updatedAt: merged.at,
		});
	});

	it("should ignore an event older than what it already has", () => {
		// Arrange
		const old = opened();
		const closed = event({ action: "closed", status: "closed" });
		fold(db, closed);

		// Act
		const transition = fold(db, old);

		// Assert
		expect(transition).toBeUndefined();
		expect(getPr(db, "cutenode/nodevu", 874)?.state).toBe("closed");
	});

	it("should keep the author, base and fork a newer hub sent when an older one sends none", () => {
		// Arrange
		fold(db, opened({ fork: true }));

		// Act
		fold(db, event({ action: "synchronize", status: "open", sha: "ccc" }));

		// Assert
		expect(getPr(db, "cutenode/nodevu", 874)).toMatchObject({
			author: "bnb",
			base: "main",
			fork: true,
			head: "ccc",
		});
	});

	it("should find a pull request whatever the repo's case", () => {
		// Arrange
		fold(db, opened());

		// Act
		const found = getPr(db, "Cutenode/NodeVu", 874);

		// Assert
		expect(found?.number).toBe(874);
	});

	it("should list by repo pattern and state, in order", () => {
		// Arrange
		fold(db, opened({ prs: [2] }));
		fold(db, opened({ prs: [1] }));
		fold(db, opened({ prs: [3], status: "closed" }));
		fold(db, opened({ repo: "bnb/swipe", prs: [9] }));

		// Act
		const open = listPrs(db, { repos: ["cutenode/*"], states: ["open"] });
		const all = listPrs(db, { repos: [], states: [] });

		// Assert
		expect(open.map((pr) => pr.number)).toEqual([1, 2]);
		expect(all.map((pr) => `${pr.repo}#${pr.number}`)).toEqual([
			"bnb/swipe#9",
			"cutenode/nodevu#1",
			"cutenode/nodevu#2",
			"cutenode/nodevu#3",
		]);
	});

	it("should skip events with no repo or pull request", () => {
		// Act
		const results = [
			fold(db, event({ repo: undefined, org: "cutenode" })),
			fold(db, event({ prs: [] })),
			fold(db, event({ kind: "pull_request_review", prs: [] })),
			fold(db, event({ kind: "merge_group", prs: [] })),
			fold(db, event({ kind: "workflow_run", sha: "aaa" })),
			fold(db, event({ kind: "push" })),
		];

		// Assert
		expect(results.every((result) => result === undefined)).toBe(true);
		expect(listPrs(db, { repos: [], states: [] })).toEqual([]);
	});
});

function review(
	actor: string,
	status: string,
	id: number,
	action = "submitted",
	// Null for a hub from before reviews carried standing.
	association: string | null = "MEMBER",
): EventSummary {
	return event({
		kind: "pull_request_review",
		action,
		actor,
		status,
		id,
		association: association ?? undefined,
	});
}

describe("review decision", () => {
	it("should count each reviewer's latest approval or change request", () => {
		// Arrange
		fold(db, opened());
		const decisions = () => getPr(db, "cutenode/nodevu", 874)?.reviewDecision;

		// Act
		const steps = [
			decisions(),
			(fold(db, review("a", "approved", 1)), decisions()),
			(fold(db, review("b", "changes_requested", 2)), decisions()),
			(fold(db, review("b", "commented", 3)), decisions()),
			(fold(db, review("b", "approved", 4)), decisions()),
		];

		// Assert
		expect(steps).toEqual([null, "approved", "changes_requested", "changes_requested", "approved"]);
	});

	it("should take back a dismissed review, whoever dismissed it", () => {
		// Arrange
		fold(db, opened());
		fold(db, review("a", "approved", 1));

		// Act
		fold(db, review("maintainer", "dismissed", 1, "dismissed"));

		// Assert
		expect(getPr(db, "cutenode/nodevu", 874)?.reviewDecision).toBeNull();
	});

	it("should not hold a dismissal it never saw submitted against whoever dismissed it", () => {
		// Arrange
		fold(db, opened());
		fold(db, review("maintainer", "approved", 2));

		// Act
		fold(db, review("maintainer", "dismissed", 1, "dismissed"));

		// Assert
		expect(getPr(db, "cutenode/nodevu", 874)?.reviewDecision).toBe("approved");
	});

	it("should count only owners, members and collaborators, and no review without standing", () => {
		// Arrange
		fold(db, opened());
		const decisions = () => getPr(db, "cutenode/nodevu", 874)?.reviewDecision;

		// Act
		const steps = [
			(fold(db, review("drive-by", "approved", 1, "submitted", "CONTRIBUTOR")), decisions()),
			(fold(db, review("old-hub", "approved", 2, "submitted", null)), decisions()),
			(fold(db, review("owner", "approved", 3, "submitted", "OWNER")), decisions()),
			(fold(db, review("drive-by", "changes_requested", 4, "submitted", "NONE")), decisions()),
			(fold(db, review("helper", "changes_requested", 5, "submitted", "COLLABORATOR")),
			decisions()),
		];

		// Assert
		expect(steps).toEqual([null, null, "approved", "approved", "changes_requested"]);
	});
});

/**
 * One run of the workflow file named after it. Each name keeps one run id unless a test
 * gives its own, so later events read as the same run moving on.
 */
function run(fields: Partial<EventSummary>): EventSummary {
	const name = fields.name ?? "CI";
	const workflow = `.github/workflows/${name.toLowerCase()}.yml`;
	const id = name.length;
	return event({ kind: "workflow_run", prs: [], name, sha: "aaa", workflow, id, ...fields });
}

describe("CI", () => {
	it("should sum up the latest of each workflow on the head, and nothing from older heads", () => {
		// Arrange
		fold(db, opened({ sha: "old" }));
		fold(db, run({ sha: "old", status: "completed", conclusion: "failure" }));
		fold(db, opened({ action: "synchronize", sha: "aaa" }));
		const ci = () => getPr(db, "cutenode/nodevu", 874)?.ci;

		// Act
		const none = ci();
		fold(db, run({ status: "in_progress" }));
		fold(db, run({ name: "Docs", status: "completed", conclusion: "success" }));
		const pending = ci();
		fold(db, run({ status: "completed", conclusion: "success", url: "https://run" }));
		const success = ci();
		fold(
			db,
			event({
				kind: "check_suite",
				name: "Socket Security",
				sha: "aaa",
				status: "completed",
				conclusion: "failure",
			}),
		);
		const failure = ci();

		// Assert
		expect([none?.state, pending?.state, success?.state, failure?.state]).toEqual([
			null,
			"pending",
			"success",
			"failure",
		]);
		expect(success?.checks).toEqual([
			expect.objectContaining({ kind: "workflow_run", name: "CI", url: "https://run" }),
			expect.objectContaining({ kind: "workflow_run", name: "Docs" }),
		]);
	});

	it("should leave out GitHub Actions' check suites, which repeat its workflow runs", () => {
		// Arrange
		fold(db, opened());

		// Act
		fold(
			db,
			event({
				kind: "check_suite",
				name: "GitHub Actions",
				sha: "aaa",
				status: "completed",
				conclusion: "cancelled",
			}),
		);

		// Assert
		expect(getPr(db, "cutenode/nodevu", 874)?.ci).toEqual({ sha: "aaa", state: null, checks: [] });
	});

	it("should count a cancelled run on the head as failing", () => {
		// Arrange
		fold(db, opened());

		// Act
		fold(db, run({ status: "completed", conclusion: "cancelled" }));

		// Assert
		expect(getPr(db, "cutenode/nodevu", 874)?.ci?.state).toBe("failure");
	});

	it("should keep a newer run when an older one arrives late", () => {
		// Arrange
		fold(db, opened());
		const older = run({ status: "in_progress" });
		fold(db, run({ status: "completed", conclusion: "success" }));

		// Act
		fold(db, older);

		// Assert
		expect(getPr(db, "cutenode/nodevu", 874)?.ci?.state).toBe("success");
	});

	it("should keep two workflows that share a name apart, so a pass can't hide a failure", () => {
		// Arrange
		fold(db, opened());

		// Act
		fold(
			db,
			run({
				id: 1,
				workflow: ".github/workflows/a.yml",
				status: "completed",
				conclusion: "failure",
			}),
		);
		fold(
			db,
			run({
				id: 2,
				workflow: ".github/workflows/b.yml",
				status: "completed",
				conclusion: "success",
			}),
		);
		const ci = getPr(db, "cutenode/nodevu", 874)?.ci;

		// Assert
		expect(ci?.state).toBe("failure");
		expect(ci?.checks.map((check) => check.workflow)).toEqual([
			".github/workflows/a.yml",
			".github/workflows/b.yml",
		]);
	});

	it("should keep every run of one workflow file apart, so a push pass can't hide a PR failure", () => {
		// Arrange
		fold(db, opened());
		const ci = () => getPr(db, "cutenode/nodevu", 874)?.ci;

		// Act: a pull_request run fails, then a push run of the same file passes.
		fold(db, run({ id: 10, status: "completed", conclusion: "failure" }));
		fold(db, run({ id: 11, status: "completed", conclusion: "success" }));
		const both = ci();
		// Re-running keeps the run id, so the re-run replaces its own failed attempt.
		fold(db, run({ id: 10, status: "completed", conclusion: "success" }));

		// Assert
		expect([both?.state, both?.checks.length]).toEqual(["failure", 2]);
		expect(ci()?.state).toBe("success");
	});
});

describe("merge queue", () => {
	it("should show the queue, its commit's CI, and why it left", () => {
		// Arrange
		fold(db, opened());
		fold(db, event({ kind: "merge_group", action: "checks_requested", sha: "qqq" }));
		fold(db, event({ kind: "workflow_run", prs: [], name: "CI", sha: "qqq", status: "queued" }));
		const queued = getPr(db, "cutenode/nodevu", 874)?.queue;

		// Act
		fold(db, event({ kind: "merge_group", action: "destroyed", status: "merged", sha: "qqq" }));

		// Assert
		expect(queued).toEqual({
			status: "queued",
			sha: "qqq",
			ci: { sha: "qqq", state: "pending", checks: [expect.objectContaining({ name: "CI" })] },
		});
		expect(getPr(db, "cutenode/nodevu", 874)?.queue?.status).toBe("merged");
	});

	it("should follow a pull request's own enqueued and dequeued events", () => {
		// Arrange
		fold(db, opened());

		// Act
		fold(db, opened({ action: "enqueued" }));
		const queued = getPr(db, "cutenode/nodevu", 874)?.queue;
		fold(db, opened({ action: "dequeued" }));
		fold(db, opened({ action: "labeled" }));

		// Assert
		expect(queued).toEqual({ status: "queued", sha: null, ci: null });
		expect(getPr(db, "cutenode/nodevu", 874)?.queue?.status).toBe("dequeued");
	});
});

describe("prune", () => {
	it("should drop long-closed pull requests with their links, and old checks no open one points at", () => {
		// Arrange
		fold(db, opened({ prs: [1], sha: "open-head" }));
		fold(db, opened({ prs: [2], status: "merged" }));
		fold(
			db,
			event({
				kind: "pull_request_review",
				prs: [2],
				action: "submitted",
				actor: "a",
				status: "approved",
				id: 7,
			}),
		);
		fold(
			db,
			event({ kind: "workflow_run", prs: [], name: "CI", sha: "open-head", status: "queued" }),
		);
		fold(db, event({ kind: "workflow_run", prs: [], name: "CI", sha: "gone", status: "queued" }));
		setLink(db, "cutenode/nodevu", 1, { owner: "kept" }, "2026-12-01T00:00:00.000Z");
		setLink(db, "cutenode/nodevu", 2, { owner: "gone" }, "2026-12-01T00:00:00.000Z");
		// Times come from a counter the other tests move, so count from the last event.
		const now = Date.parse(event({ kind: "ping" }).at) + keepClosedMs;

		// Act
		const dropped = prune(db, now);

		// Assert
		expect(keepChecksMs).toBeLessThan(keepClosedMs);
		expect(dropped).toBe(4);
		expect(getPr(db, "cutenode/nodevu", 1)?.link).toEqual({ owner: "kept", note: null });
		expect(listPrs(db, { repos: [], states: [] }).map((pr) => pr.number)).toEqual([1]);
		expect(getPr(db, "cutenode/nodevu", 1)?.ci?.checks).toHaveLength(1);
	});
});

describe("links", () => {
	it("should set, keep, clear and drop a pull request's owner and note", () => {
		// Arrange
		fold(db, opened());
		const at = "2026-12-01T00:00:00.000Z";
		const link = () => getPr(db, "cutenode/nodevu", 874)?.link;

		// Act
		const steps = [
			link(),
			(setLink(db, "cutenode/nodevu", 874, { owner: "rly-pr-store" }, at), link()),
			(setLink(db, "cutenode/nodevu", 874, { note: "waiting on review" }, at), link()),
			(setLink(db, "cutenode/nodevu", 874, { owner: "" }, at), link()),
			(setLink(db, "cutenode/nodevu", 874, { note: "" }, at), link()),
		];

		// Assert
		expect(steps).toEqual([
			null,
			{ owner: "rly-pr-store", note: null },
			{ owner: "rly-pr-store", note: "waiting on review" },
			{ owner: null, note: "waiting on review" },
			null,
		]);
	});
});

function line(each: unknown): string {
	return `${JSON.stringify(each)}\n`;
}

describe("reactions", () => {
	it("should run nothing for a transition the store doesn't hold", async () => {
		// Arrange
		const io = {
			stdout: () => undefined,
			stderr: () => undefined,
			env: { PATH: process.env.PATH, HOME: state },
			signal: new AbortController().signal,
			pid: process.pid,
			platform: "linux" as const,
			exec: makeExec(),
		};
		const config = { on: { merged: "echo ran >> reactions" } };
		const merged = { repo: "cutenode/nodevu", number: 874, from: "open", to: "merged" } as const;
		fold(db, opened());

		// Act
		const forged = await react(db, io, config, [merged]);
		const real = fold(db, event({ action: "closed", status: "merged" }));
		const ran = await react(db, io, config, real ? [real] : []);

		// Assert
		expect(forged).toEqual([]);
		expect(ran).toEqual([{ repo: "cutenode/nodevu", number: 874, event: "merged", code: 0 }]);
	});
});

describe("backfill", () => {
	it("should fold the rotated file, then the current one, once", async () => {
		// Arrange
		const dir = join(state, "events");
		await mkdir(dir);
		await writeFile(join(dir, "all.jsonl.1"), line(opened()) + line(event({ kind: "check_run" })));
		await writeFile(
			join(dir, "all.jsonl"),
			`not json "kind":"pull_request"\n${JSON.stringify({ kind: "resumed", at: "x", seq: 1, from: 0, replayed: 0 })} "kind":"pull_request"\n${line(event({ action: "closed", status: "merged" }))}`,
		);

		// Act
		const first = await backfill(db, dir);
		const second = await backfill(db, dir);

		// Assert
		expect([first, second]).toEqual([2, undefined]);
		expect(getPr(db, "cutenode/nodevu", 874)?.state).toBe("merged");
	});

	it("should mark an empty events folder as done", async () => {
		// Act
		const first = await backfill(db, join(state, "nowhere"));
		const second = await backfill(db, join(state, "nowhere"));

		// Assert
		expect([first, second]).toEqual([0, undefined]);
	});
});

describe("migrate", () => {
	it("should refuse steps out of order, and run each step once", async () => {
		// Arrange
		// One step past the store's own, which the store already ran.
		const steps = [
			...migrations,
			defineStoreMigration(migrations.length + 1, "CREATE TABLE extra (x)"),
		];

		// Act
		migrate(db, steps);
		migrate(db, steps);
		const reopened = await openStore({ config: join(state, "config"), state });

		// Assert
		expect(() => migrate(db, [defineStoreMigration(2, "SELECT 1")])).toThrow(
			"migration 1 declares version 2",
		);
		expect(db.prepare("PRAGMA user_version").get()).toEqual({
			user_version: migrations.length + 1,
		});
		expect(() => db.prepare("SELECT x FROM extra").all()).not.toThrow();
		reopened.close();
	});

	it("should leave a failed step's changes out", () => {
		// Act
		const steps = [
			...migrations,
			defineStoreMigration(migrations.length + 1, "CREATE TABLE half (x); nope"),
		];

		// Assert
		expect(() => migrate(db, steps)).toThrow("syntax error");
		expect(() => db.prepare("SELECT x FROM half").all()).toThrow("no such table");
	});
});

describe("sparse events", () => {
	it("should keep what an event has and leave the rest empty", () => {
		// Arrange
		fold(db, opened());

		// Act
		fold(
			db,
			event({ kind: "pull_request_review", action: "submitted", status: "approved", id: 1 }),
		);
		fold(db, event({ kind: "check_suite", name: "Socket Security", sha: "aaa" }));
		fold(db, event({ kind: "merge_group", action: "destroyed", sha: "qqq" }));

		// Assert
		expect(getPr(db, "cutenode/nodevu", 874)).toMatchObject({
			reviewDecision: null,
			queue: { status: "left", sha: "qqq" },
			ci: {
				state: "pending",
				checks: [
					{
						kind: "check_suite",
						name: "Socket Security",
						status: null,
						conclusion: null,
						url: null,
					},
				],
			},
		});
	});
});

describe("formatPr", () => {
	it("should print the state, CI, reviews and queue that are known, without control characters", () => {
		// Arrange
		fold(db, opened());
		fold(db, review("a", "approved", 1));
		fold(db, event({ kind: "merge_group", action: "checks_requested", sha: "qqq" }));
		const bare = { ...opened(), prs: [5], name: undefined, branch: undefined };
		fold(db, bare);
		fold(db, opened({ prs: [6], branch: "bnb/x\u001b[0m", name: "a\u0085b" }));

		// Act
		const lines = listPrs(db, { repos: [], states: [] }).map(formatPr);

		// Assert
		expect(lines).toEqual([
			"cutenode/nodevu#5 open",
			'cutenode/nodevu#6 open bnb/x[0m "ab"',
			'cutenode/nodevu#874 open approved queue queued bnb/fix "fix the thing"',
		]);
	});
});
