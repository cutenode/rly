import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { goodToken, startFakeHub, type FakeHub } from "../../test/fake-hub.ts";
import type { EventSummary } from "../events/summary.ts";
import { dirsFrom } from "./config.ts";
import { run } from "./main.ts";
import { openStore } from "./prs/db.ts";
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

function cli(argv: string[], env: Record<string, string> = {}) {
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
		exec: () => Promise.reject(new Error("these commands run no programs")),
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

	it("should backfill from the files it wrote before it had a store", async () => {
		// Arrange
		const events = join(home, "state/rly/events");
		await mkdir(events, { recursive: true });
		await writeFile(
			join(events, "all.jsonl"),
			line({ ...opened, prs: [3], branch: "bnb/three" }, 1) +
				line({ ...opened, prs: [4], branch: "bnb/four" }, 2),
		);
		// Act
		const mirror = cli(["mirror"]);
		await until(async () => (await pr("cutenode/nodevu#4")) !== undefined);
		mirror.stop();
		await mirror.done;
		const all = await cli(["prs", "--state", "all", "--json"]).done;

		// Assert
		expect(all.json<PrView[]>().map((each) => [each.number, each.state, each.branch])).toEqual([
			[3, "open", "bnb/three"],
			[4, "open", "bnb/four"],
		]);
	});

	it("should keep writing files when the store fails", async () => {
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
		const mirror = cli(["mirror"]);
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

describe("rly pr and rly prs", () => {
	it("should warn on stderr that the store may be stale with no mirror running", async () => {
		// Act
		const result = await cli(["prs", "--json"]).done;
		const noHub = await cli(["prs"], { RLY_HUB: "" }).done;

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
		expect(missing.stderr).toContain("fix: Check the number, or look it up with `gh pr view`");
	});
});
