import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { goodToken, startFakeHub, type FakeHub } from "../../test/fake-hub.ts";
import type { EventSummary } from "../events/summary.ts";
import { dirsFrom } from "./config.ts";
import { run } from "./main.ts";
import { openStore } from "./prs/db.ts";
import { makeExec, type Exec } from "./proc.ts";
import type { PrView } from "./prs/types.ts";

let hub: FakeHub;
let home: string;

beforeEach(async () => {
	hub = await startFakeHub();
	home = await mkdtemp(join(tmpdir(), "rly-prs-"));
});

afterEach(async () => {
	await hub.close();
});

/** A check suite on a pull request's head, with its workflow run when it's GitHub Actions'. */
interface Suite {
	id: number;
	app: string;
	status: string;
	conclusion?: string;
	run?: { id: number; name: string; path: string };
}

/** What GitHub holds, as `gh api graphql` and `gh pr view` answer it. */
interface GitHub {
	open: Record<
		string,
		{
			number: number;
			title: string;
			head: string;
			branch: string;
			fork?: boolean;
			/** Who opened it. Defaults to bnb; null is a deleted account. */
			author?: string | null;
			/** The commit GitHub gives checks for, when it isn't the head. */
			suitesOn?: string;
			reviews?: { id: number; state: string; by: string | null; association: string }[];
			suites?: Suite[];
		}[]
	>;
	closed: Record<string, { state: "MERGED" | "CLOSED"; mergedAt: string | null; head: string }>;
	/** When set, gh fails with this on stderr. */
	error?: string;
}

/** A fake gh over `github`. Everything else, like git, runs for real. */
function gh(github: GitHub): Exec {
	const real = makeExec();
	return async (program, args, options) => {
		if (program !== "gh") return real(program, args, options);
		if (github.error) return { code: 1, stdout: "", stderr: github.error };
		if (args[1] === "graphql") {
			const field = (name: string) =>
				args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
			const repo = `${field("owner")}/${field("name")}`;
			const prs = github.open[repo] ?? [];
			const number = field("number");
			if (number !== undefined) {
				const each = prs.find((candidate) => candidate.number === Number(number));
				return ok(
					pages(reviewNodes(each?.reviews), (reviews) => ({
						data: { repository: { pullRequest: { reviews } } },
					})),
				);
			}
			const oid = field("oid");
			if (oid !== undefined) {
				const each = prs.find((candidate) => (candidate.suitesOn ?? candidate.head) === oid);
				return ok(
					pages((each?.suites ?? []).map(suiteNode), (checkSuites) => ({
						data: { repository: { object: { checkSuites } } },
					})),
				);
			}
			// One page per pull request, so every test reads more than one page.
			return ok(
				prs.map((each) => {
					const [reviews] = pages(reviewNodes(each.reviews), (page) => page);
					const [checkSuites] = pages((each.suites ?? []).map(suiteNode), (page) => page);
					return {
						data: {
							repository: {
								pullRequests: {
									nodes: [
										{
											number: each.number,
											title: each.title,
											author: each.author === null ? null : { login: each.author ?? "bnb" },
											headRefName: each.branch,
											baseRefName: "main",
											headRefOid: each.head,
											isCrossRepository: each.fork ?? false,
											url: `https://github.com/${repo}/pull/${each.number}`,
											reviews,
											commits: {
												nodes: [{ commit: { oid: each.suitesOn ?? each.head, checkSuites } }],
											},
										},
									],
								},
							},
						},
					};
				}),
			);
		}
		const repo = args[args.indexOf("--repo") + 1] ?? "";
		const closed = github.closed[`${repo}#${args[2]}`];
		if (!closed) return { code: 1, stdout: "", stderr: "no pull requests found" };
		return {
			code: 0,
			stdout: JSON.stringify({ ...closed, headRefOid: closed.head }),
			stderr: "",
		};
	};
}

// gh --paginate --slurp: one entry per page of 100.
const pages = <T>(nodes: T[], wrap: (page: unknown) => unknown) =>
	Array.from({ length: Math.max(1, Math.ceil(nodes.length / 100)) }, (_, page) =>
		wrap({
			pageInfo: { hasNextPage: (page + 1) * 100 < nodes.length },
			nodes: nodes.slice(page * 100, (page + 1) * 100),
		}),
	);
const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });

/** Reviews as GitHub lists them for sync's query, which asks only for those that decide. */
function reviewNodes(reviews: GitHub["open"][string][number]["reviews"] = []) {
	return reviews
		.filter((review) => ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state))
		.map((review) => ({
			databaseId: review.id,
			state: review.state,
			authorAssociation: review.association,
			author: review.by === null ? null : { login: review.by },
		}));
}

function suiteNode(suite: Suite) {
	return {
		databaseId: suite.id,
		status: suite.status,
		conclusion: suite.conclusion ?? null,
		app: { name: suite.app },
		workflowRun: suite.run
			? {
					databaseId: suite.run.id,
					url: `https://run/${suite.run.id}`,
					workflow: { name: suite.run.name },
					file: { path: suite.run.path },
				}
			: null,
	};
}

const noGitHub: GitHub = { open: {}, closed: {} };

function cli(argv: string[], github: GitHub = noGitHub, env: Record<string, string> = {}) {
	const stop = new AbortController();
	let stdout = "";
	let stderr = "";
	const done = run(argv, {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		env: {
			HOME: home,
			XDG_CONFIG_HOME: join(home, "config"),
			XDG_STATE_HOME: join(home, "state"),
			RLY_HUB: hub.url,
			RLY_TOKEN: goodToken,
			...env,
		},
		signal: stop.signal,
		pid: process.pid,
		platform: "linux",
		exec: gh(github),
	}).then((code) => ({ code, stdout, stderr, json: <T>() => JSON.parse(stdout) as T }));
	return { done, stop: () => stop.abort() };
}

async function pr(ref: string): Promise<PrView | undefined> {
	const result = await cli(["pr", ref, "--json"]).done;
	return result.code === 0 ? result.json<PrView>() : undefined;
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 400; i += 1) {
		if (await condition()) return;
		await sleep(10);
	}
	throw new Error("timed out waiting for a condition");
}

const opened: Partial<EventSummary> = {
	kind: "pull_request",
	action: "opened",
	prs: [874],
	name: "fix the thing",
	branch: "bnb/fix",
	base: "main",
	author: "bnb",
	sha: "aaa",
	status: "open",
};

/** An event line from a minute ago, as an earlier mirror wrote it. */
function line(fields: Partial<EventSummary>, seq: number): string {
	const at = new Date(Date.now() - 60_000 + seq).toISOString();
	return `${JSON.stringify({ seq, at, delivery: `d${seq}`, repo: "cutenode/nodevu", ...fields })}\n`;
}

describe("rly mirror and the store", () => {
	it("should fold live events, so rly pr shows CI on the current head", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push(opened);
		hub.push({
			kind: "workflow_run",
			prs: [],
			name: "CI",
			workflow: ".github/workflows/ci.yml",
			sha: "aaa",
			status: "completed",
			conclusion: "failure",
			url: "https://run/1",
		});
		// A name off the wire can carry a bell or a line break, which the text drops.
		hub.push({
			kind: "workflow_run",
			prs: [],
			name: "Docs\u0007\r\n",
			sha: "aaa",
			status: "queued",
		});
		hub.push({ kind: "check_run", prs: [874], name: "lint", conclusion: "failure" });
		await until(async () => (await pr("cutenode/nodevu#874"))?.ci?.checks.length === 2);
		const text = await cli(["pr", "cutenode/nodevu#874"]).done;
		const list = await cli(["prs"]).done;
		mirror.stop();
		await mirror.done;

		// Assert
		expect(text.stdout).toBe(
			'cutenode/nodevu#874 open ci failure bnb/fix "fix the thing"\n  CI failure https://run/1\n  Docs queued\n',
		);
		expect(text.stderr).toBe("");
		expect(list.stdout).toBe('cutenode/nodevu#874 open ci failure bnb/fix "fix the thing"\n');
	});

	it("should backfill from the files it wrote before, then resync open pull requests", async () => {
		// Arrange
		const events = join(home, "state/rly/events");
		await mkdir(events, { recursive: true });
		await writeFile(
			join(events, "all.jsonl"),
			line({ ...opened, prs: [3], branch: "bnb/three" }, 1) +
				line({ ...opened, prs: [4], branch: "bnb/four" }, 2),
		);
		const github: GitHub = {
			open: {
				"cutenode/nodevu": [
					{ number: 4, title: "four", head: "fff", branch: "bnb/four" },
					{ number: 9, title: "older", head: "999", branch: "bnb/nine" },
				],
			},
			closed: {
				"cutenode/nodevu#3": { state: "MERGED", mergedAt: "2026-12-01T00:00:00Z", head: "333" },
			},
		};

		// Act
		const mirror = cli(["mirror"], github);
		await until(async () => (await pr("cutenode/nodevu#3"))?.state === "merged");
		mirror.stop();
		await mirror.done;
		const all = await cli(["prs", "--state", "all", "--json"]).done;

		// Assert
		expect(
			all.json<PrView[]>().map((each) => [each.number, each.state, each.head, each.mergedAt]),
		).toEqual([
			[3, "merged", "333", "2026-12-01T00:00:00Z"],
			[4, "open", "fff", null],
			[9, "open", "999", null],
		]);
	});

	it("should resync when the hub's retention dropped events it hadn't read", async () => {
		// Arrange
		const github: GitHub = {
			open: {},
			closed: { "cutenode/nodevu#874": { state: "CLOSED", mergedAt: null, head: "aaa" } },
		};
		const first = cli(["mirror"], github);
		await until(() => hub.connections.length === 1);
		hub.push(opened);
		await until(async () => (await pr("cutenode/nodevu#874"))?.state === "open");
		first.stop();
		await first.done;
		hub.push({ kind: "push", prs: [] });
		hub.push({ kind: "push", prs: [] });
		hub.retainFrom(3);

		// Act
		const second = cli(["mirror"], github);
		await until(async () => (await pr("cutenode/nodevu#874"))?.state === "closed");
		second.stop();
		await second.done;

		// Assert
		expect((await pr("cutenode/nodevu#874"))?.mergedAt).toBeNull();
	});

	it("should keep writing files when the store or the resync fails", async () => {
		// Arrange
		const events = join(home, "state/rly/events");
		await mkdir(events, { recursive: true });
		await writeFile(join(events, "all.jsonl"), line(opened, 1));
		const store = await openStore(dirsFrom({ HOME: home, XDG_STATE_HOME: join(home, "state") }));
		store.exec(
			"CREATE TRIGGER broken BEFORE INSERT ON checks BEGIN SELECT RAISE(ABORT, 'broken'); END",
		);
		// An old closed pull request for pruning to drop, which this makes fail too.
		store.exec(
			"INSERT INTO prs (repo, number, state, updated_at) VALUES ('cutenode/nodevu', 1, 'closed', '2020-01-01')",
		);
		store.exec("CREATE TRIGGER stuck BEFORE DELETE ON prs BEGIN SELECT RAISE(ABORT, 'stuck'); END");
		store.close();
		const mirror = cli(["mirror"], { ...noGitHub, error: "HTTP 502" });
		await until(() => hub.connections.length === 1);

		// Act
		hub.push({ kind: "workflow_run", prs: [], name: "CI", sha: "aaa", status: "queued" });
		hub.push({ ...opened, name: "renamed" });
		await until(async () => (await pr("cutenode/nodevu#874"))?.title === "renamed");
		mirror.stop();
		const result = await mirror.done;

		// Assert
		expect(result.code).toBe(0);
		const written = await readFile(join(events, "all.jsonl"), "utf8");
		expect(written.trim().split("\n")).toHaveLength(3);
	});
});

describe("rly sync", () => {
	it("should reread the repos named, and say what changed", async () => {
		// Arrange
		const github: GitHub = {
			open: { "bnb/swipe": [{ number: 2, title: "two", head: "222", branch: "bnb/two" }] },
			closed: {},
		};

		// Act
		const result = await cli(["sync", "--repo", "bnb/swipe", "--json"], github).done;
		const text = await cli(["sync", "--repo", "bnb/swipe"], github).done;

		// Assert
		expect(result.json()).toEqual({
			repos: [
				{
					repo: "bnb/swipe",
					open: 1,
					changed: [{ repo: "bnb/swipe", number: 2, from: null, to: "open" }],
				},
			],
			reactions: [],
		});
		expect(text.stdout).toBe("bnb/swipe: 1 open, 0 changed\n");
	});

	it("should fill in the reviews and checks it missed, the way their events would have", async () => {
		// Arrange
		const github: GitHub = {
			open: {
				"bnb/swipe": [
					{
						number: 2,
						title: "two",
						head: "222",
						branch: "bnb/two",
						reviews: [
							{ id: 10, state: "COMMENTED", by: "v10101a", association: "CONTRIBUTOR" },
							{ id: 11, state: "APPROVED", by: "bnb", association: "MEMBER" },
							{ id: 12, state: "PENDING", by: "bnb", association: "MEMBER" },
							{ id: 13, state: "DISMISSED", by: null, association: "NONE" },
						],
						suites: [
							{
								id: 20,
								app: "GitHub Actions",
								status: "COMPLETED",
								conclusion: "FAILURE",
								run: { id: 30, name: "CI", path: ".github/workflows/ci.yml" },
							},
							{ id: 21, app: "Socket Security", status: "COMPLETED", conclusion: "SUCCESS" },
							// Requested, and never run: GitHub sends no event for these.
							{ id: 22, app: "CodSpeed", status: "QUEUED" },
							{ id: 23, app: "GitHub Actions", status: "QUEUED" },
						],
					},
				],
			},
			closed: {},
		};

		// Act
		await cli(["sync", "--repo", "bnb/swipe"], github).done;
		const view = (await cli(["pr", "bnb/swipe#2", "--json"]).done).json<PrView>();

		// Assert
		expect(view.reviewDecision).toBe("approved");
		expect(view.ci).toEqual({
			sha: "222",
			state: "failure",
			checks: [
				{
					kind: "workflow_run",
					name: "CI",
					workflow: ".github/workflows/ci.yml",
					status: "completed",
					conclusion: "failure",
					url: "https://run/30",
					at: expect.any(String),
				},
				{
					kind: "check_suite",
					name: "Socket Security",
					workflow: null,
					status: "completed",
					conclusion: "success",
					url: null,
					at: expect.any(String),
				},
			],
		});
	});

	it("should page through reviews and suites past the first 100", async () => {
		// Arrange
		const approvals = Array.from({ length: 100 }, (_, i) => ({
			id: i + 1,
			state: "APPROVED",
			by: "bnb",
			association: "MEMBER",
		}));
		const passing = Array.from({ length: 100 }, (_, i) => ({
			id: i + 1,
			app: `App ${i}`,
			status: "COMPLETED",
			conclusion: "SUCCESS",
		}));
		const github: GitHub = {
			open: {
				"bnb/swipe": [
					{
						number: 2,
						title: "two",
						head: "222",
						branch: "bnb/two",
						reviews: [
							...approvals,
							{ id: 101, state: "CHANGES_REQUESTED", by: "bnb", association: "MEMBER" },
						],
						suites: [
							...passing,
							{
								id: 101,
								app: "GitHub Actions",
								status: "COMPLETED",
								conclusion: "FAILURE",
								run: { id: 30, name: "CI", path: ".github/workflows/ci.yml" },
							},
						],
					},
				],
			},
			closed: {},
		};

		// Act
		await cli(["sync", "--repo", "bnb/swipe"], github).done;
		const view = (await cli(["pr", "bnb/swipe#2", "--json"]).done).json<PrView>();

		// Assert
		expect(view.reviewDecision).toBe("changes_requested");
		expect(view.ci?.state).toBe("failure");
		expect(view.ci?.checks).toHaveLength(101);
	});

	it("should keep checks GitHub gives for another commit off the head", async () => {
		// Arrange
		const github: GitHub = {
			open: {
				"bnb/swipe": [
					{
						number: 2,
						title: "two",
						head: "222",
						branch: "bnb/two",
						suitesOn: "111",
						suites: [
							{
								id: 20,
								app: "GitHub Actions",
								status: "COMPLETED",
								conclusion: "FAILURE",
								run: { id: 30, name: "CI", path: ".github/workflows/ci.yml" },
							},
						],
					},
				],
			},
			closed: {},
		};

		// Act
		await cli(["sync", "--repo", "bnb/swipe"], github).done;
		const view = (await cli(["pr", "bnb/swipe#2", "--json"]).done).json<PrView>();

		// Assert
		expect(view.ci).toEqual({ sha: "222", state: null, checks: [] });
	});

	it("should default to the repos in config and the store", async () => {
		// Arrange
		await mkdir(join(home, "config/rly"), { recursive: true });
		await writeFile(
			join(home, "config/rly/config.json"),
			JSON.stringify({
				owner: {
					workerName: "rly",
					webhookSecret: "s",
					adminToken: "a",
					repos: ["cutenode/*", "bnb/swipe"],
				},
			}),
		);
		const github: GitHub = {
			open: {
				"bnb/swipe": [{ number: 2, title: "two", head: "222", branch: "bnb/two" }],
				"cutenode/nodevu": [{ number: 5, title: "five", head: "555", branch: "bnb/five" }],
			},
			closed: {},
		};
		await cli(["sync", "--repo", "cutenode/nodevu"], github).done;

		// Act
		const result = await cli(["sync"], github).done;

		// Assert
		expect(result.stdout).toBe(
			"bnb/swipe: 1 open, 1 changed\ncutenode/nodevu: 1 open, 0 changed\n",
		);
	});

	it("should say there's nothing to sync with no repos known", async () => {
		// Act
		const result = await cli(["sync"]).done;

		// Assert
		expect(result.stdout).toBe("no repos to sync. Pass --repo owner/name\n");
	});

	it("should fail with a fix when gh can't read the repo", async () => {
		// Act
		const result = await cli(["sync", "--repo", "bnb/swipe", "--json"], {
			...noGitHub,
			error: "HTTP 404",
		}).done;

		// Assert
		expect(result.code).toBe(1);
		expect(JSON.parse(result.stderr)).toEqual({
			error: "gh couldn't read bnb/swipe's pull requests",
			why: "HTTP 404",
			fix: "Check `gh auth status` can see the repo, then run `rly sync` again",
		});
	});
});

describe("rly pr and rly prs", () => {
	it("should warn on stderr that the store may be stale with no mirror running", async () => {
		// Act
		const result = await cli(["prs", "--json"]).done;
		const noHub = await cli(["prs"], noGitHub, { RLY_HUB: "" }).done;

		// Assert
		expect(result.stdout).toBe("[]\n");
		expect(JSON.parse(result.stderr)).toMatchObject({ stale: true });
		expect(noHub.stderr).toContain("no mirror is running");
	});

	it("should refuse a bad ref or state, and say how to find a missing one", async () => {
		// Act
		const badRef = await cli(["pr", "874"]).done;
		const badState = await cli(["prs", "--state", "draft"]).done;
		const missing = await cli(["pr", "cutenode/nodevu#874"]).done;

		// Assert
		expect([badRef.code, badState.code, missing.code]).toEqual([2, 2, 1]);
		expect(badRef.stderr).toContain("isn't a pull request");
		expect(badState.stderr).toContain("fix: Use open, merged, closed or all");
		expect(missing.stderr).toContain("fix: Run `rly sync`");
	});
});

const nodevu: GitHub = {
	open: {
		"cutenode/nodevu": [
			{ number: 874, title: "fix the thing", head: "aaa", branch: "bnb/fix" },
			{ number: 875, title: "from a fork", head: "bbb", branch: "bnb/fix", fork: true },
		],
	},
	closed: {},
};

/** A checkout of cutenode/nodevu with a worktree on bnb/fix, named in config with ~. */
async function checkout(): Promise<string> {
	const git = (args: string[], cwd: string) =>
		makeExec()("git", args, { cwd, env: { ...process.env, HOME: home } });
	await mkdir(join(home, "src"), { recursive: true });
	await git(["init", "-q", "nodevu"], join(home, "src"));
	await git(
		["worktree", "add", "-q", "--orphan", "-b", "bnb/fix", "../nodevu-fix"],
		join(home, "src/nodevu"),
	);
	await writeConfig({ local: { "cutenode/nodevu": "~/src/nodevu" } });
	return realpath(join(home, "src/nodevu-fix"));
}

async function writeConfig(config: unknown): Promise<void> {
	await mkdir(join(home, "config/rly"), { recursive: true });
	await writeFile(join(home, "config/rly/config.json"), JSON.stringify(config));
}

describe("rly link and local worktrees", () => {
	it("should show the worktree on each pull request's branch, and none for a fork's", async () => {
		// Arrange
		const worktree = await checkout();
		await cli(["sync", "--repo", "cutenode/nodevu"], nodevu).done;

		// Act
		const listed = await cli(["prs", "--json"]).done;
		const text = await cli(["pr", "cutenode/nodevu#874"]).done;

		// Assert
		expect(listed.json<PrView[]>().map((each) => [each.number, each.worktree])).toEqual([
			[874, worktree],
			[875, null],
		]);
		expect(text.stdout).toContain(`\n  worktree ${worktree}\n`);
	});

	it("should give no worktree to a fork whose author's account is gone", async () => {
		// Arrange
		const worktree = await checkout();
		const github: GitHub = {
			open: {
				"cutenode/nodevu": [
					{ number: 874, title: "fix the thing", head: "aaa", branch: "bnb/fix" },
					{ number: 876, title: "ghost", head: "ccc", branch: "bnb/fix", fork: true, author: null },
				],
			},
			closed: {},
		};

		// Act
		await cli(["sync", "--repo", "cutenode/nodevu"], github).done;
		const listed = await cli(["prs", "--json"]).done;

		// Assert
		expect(listed.json<PrView[]>().map((each) => [each.number, each.fork, each.worktree])).toEqual([
			[874, false, worktree],
			[876, true, null],
		]);
	});

	it("should label a pull request with an owner and note, and clear them", async () => {
		// Arrange
		await cli(["sync", "--repo", "cutenode/nodevu"], nodevu).done;

		// Act
		const linked = await cli([
			"link",
			"cutenode/nodevu#874",
			"--owner",
			"pr-store",
			"--note",
			"next: docs",
		]).done;
		const listed = await cli(["prs"]).done;
		const cleared = await cli([
			"link",
			"cutenode/nodevu#874",
			"--owner",
			"",
			"--note",
			"",
			"--json",
		]).done;

		// Assert
		expect(linked.stdout).toBe(
			'cutenode/nodevu#874 open owner pr-store bnb/fix "fix the thing"\n  note next: docs\n',
		);
		expect(listed.stdout).toContain('#874 open owner pr-store bnb/fix "fix the thing"\n');
		expect(cleared.json<PrView>().link).toBeNull();
	});

	it("should say which checkout it couldn't read, and still answer", async () => {
		// Arrange
		await cli(["sync", "--repo", "cutenode/nodevu"], nodevu).done;
		await writeConfig({ local: { "cutenode/nodevu": join(home, "missing") } });

		// Act
		const result = await cli(["pr", "cutenode/nodevu#874"]).done;

		// Assert
		expect(result.code).toBe(0);
		expect(result.stderr).toContain(`can't read the worktrees in ${join(home, "missing")}`);
		expect(result.stdout).toBe('cutenode/nodevu#874 open bnb/fix "fix the thing"\n');
	});

	it("should refuse to link a pull request the store doesn't have", async () => {
		// Act
		const result = await cli(["link", "cutenode/nodevu#874", "--owner", "x"]).done;

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("no cutenode/nodevu#874 in the store");
	});
});

/** Appends one line per run to ~/reactions, with every variable rly passes. */
const record =
	'printf "%s %s %s %s %s %s %s\\n" "$RLY_EVENT" "$RLY_REPO" "$RLY_PR" "$RLY_BRANCH" "$RLY_HEAD" "$RLY_WORKTREE" "$RLY_CHECKOUT" >> reactions';

async function reactions(): Promise<string[]> {
	const text = await readFile(join(home, "reactions"), "utf8").catch(() => "");
	return text.split("\n").filter(Boolean);
}

describe("reactions", () => {
	it("should run the on command once per pull request and event, with its worktree", async () => {
		// Arrange
		const worktree = await checkout();
		const checkoutDir = join(home, "src/nodevu");
		await writeConfig({
			local: { "cutenode/nodevu": "~/src/nodevu" },
			on: { merged: record, closed: record },
		});
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push(opened);
		hub.push({ ...opened, action: "closed", status: "closed" });
		hub.push({ ...opened, action: "reopened", status: "open" });
		hub.push({ ...opened, action: "closed", status: "closed" });
		// First heard of as merged, so the store never saw it open.
		hub.push({ ...opened, prs: [876], branch: "bnb/late", action: "closed", status: "merged" });
		hub.push({ ...opened, prs: [875], branch: "bnb/other", sha: "bbb" });
		hub.push({
			...opened,
			prs: [875],
			branch: "bnb/other",
			sha: "bbb",
			action: "closed",
			status: "merged",
		});
		await until(async () => (await reactions()).length === 2);
		await until(async () => (await pr("cutenode/nodevu#874"))?.state === "closed");
		mirror.stop();
		await mirror.done;

		// Assert
		expect(await reactions()).toEqual([
			`closed cutenode/nodevu 874 bnb/fix aaa ${worktree} ${checkoutDir}`,
			`merged cutenode/nodevu 875 bnb/other bbb  ${checkoutDir}`,
		]);
	});

	it("should run from rly sync when only GitHub saw the merge, and report a failure", async () => {
		// Arrange
		await cli(["sync", "--repo", "cutenode/nodevu"], nodevu).done;
		await writeConfig({ on: { merged: 'echo "worktree busy" >&2; exit 3' } });
		const merged: GitHub = {
			open: {},
			closed: {
				"cutenode/nodevu#874": { state: "MERGED", mergedAt: "2026-12-01T00:00:00Z", head: "aaa" },
				"cutenode/nodevu#875": { state: "CLOSED", mergedAt: null, head: "bbb" },
			},
		};

		// Act
		const first = await cli(["sync", "--repo", "cutenode/nodevu", "--json"], merged).done;
		const again = await cli(["sync", "--repo", "cutenode/nodevu", "--json"], merged).done;

		// Assert
		expect(first.json<{ reactions: unknown[] }>().reactions).toEqual([
			{ repo: "cutenode/nodevu", number: 874, event: "merged", code: 3, why: "worktree busy" },
		]);
		expect(again.json<{ reactions: unknown[] }>().reactions).toEqual([]);
	});

	it("should react to a close the mirror's own resync found", async () => {
		// Arrange
		await writeConfig({ on: { closed: record } });
		const github: GitHub = {
			open: {},
			closed: { "cutenode/nodevu#874": { state: "CLOSED", mergedAt: null, head: "aaa" } },
		};
		const first = cli(["mirror"], github);
		await until(() => hub.connections.length === 1);
		hub.push(opened);
		await until(async () => (await pr("cutenode/nodevu#874"))?.state === "open");
		first.stop();
		await first.done;
		hub.push({ kind: "push", prs: [] });
		hub.push({ kind: "push", prs: [] });
		hub.retainFrom(3);

		// Act
		const second = cli(["mirror"], github);
		await until(async () => (await reactions()).length === 1);
		second.stop();
		await second.done;

		// Assert
		expect(await reactions()).toEqual(["closed cutenode/nodevu 874 bnb/fix aaa  "]);
	});

	it("should keep mirroring when a reaction can't be recorded", async () => {
		// Arrange
		await writeConfig({ on: { closed: record } });
		const store = await openStore(dirsFrom({ HOME: home, XDG_STATE_HOME: join(home, "state") }));
		store.exec(
			"CREATE TRIGGER broken BEFORE INSERT ON reactions BEGIN SELECT RAISE(ABORT, 'broken'); END",
		);
		store.close();
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push(opened);
		hub.push({ ...opened, action: "closed", status: "closed" });
		hub.push({ ...opened, prs: [875] });
		await until(async () => (await pr("cutenode/nodevu#875"))?.state === "open");
		mirror.stop();
		const result = await mirror.done;

		// Assert
		expect(result.code).toBe(0);
		expect(await reactions()).toEqual([]);
	});

	it("should say in text which on commands rly sync ran", async () => {
		// Arrange
		await cli(["sync", "--repo", "cutenode/nodevu"], nodevu).done;
		await writeConfig({ on: { closed: "true" } });
		const closed: GitHub = {
			open: {
				"cutenode/nodevu": [
					{ number: 874, title: "fix the thing", head: "aaa", branch: "bnb/fix" },
				],
			},
			closed: { "cutenode/nodevu#875": { state: "CLOSED", mergedAt: null, head: "bbb" } },
		};

		// Act
		const result = await cli(["sync", "--repo", "cutenode/nodevu"], closed).done;

		// Assert
		expect(result.stdout).toBe(
			"cutenode/nodevu: 1 open, 1 changed\ncutenode/nodevu#875: on closed exited 0\n",
		);
	});

	it("should never react to what the backfill folds", async () => {
		// Arrange
		const events = join(home, "state/rly/events");
		await mkdir(events, { recursive: true });
		await writeFile(
			join(events, "all.jsonl"),
			line(opened, 1) + line({ ...opened, action: "closed", status: "merged" }, 2),
		);
		await writeConfig({ on: { merged: record } });

		// Act
		const mirror = cli(["mirror"]);
		await until(async () => (await pr("cutenode/nodevu#874"))?.state === "merged");
		mirror.stop();
		await mirror.done;

		// Assert
		expect(await reactions()).toEqual([]);
	});
});
