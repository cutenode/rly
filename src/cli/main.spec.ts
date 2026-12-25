import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { goodToken, startFakeHub, type FakeHub } from "../../test/fake-hub.ts";
import { modeOf, modesApply } from "../../test/modes.ts";
import { run } from "./main.ts";
import { disk as realDisk, type Disk } from "./mirror.ts";
import { hashToken, lockMirror, writeMirrorState } from "./state.ts";

let hub: FakeHub;
let home: string;

beforeEach(async () => {
	hub = await startFakeHub();
	home = await mkdtemp(join(tmpdir(), "rly-cli-"));
});

afterEach(async () => {
	await hub.close();
});

describe("rly wait", () => {
	it("should print the first matching event as JSON and exit 0", async () => {
		// Arrange
		const waiting = cli(["wait", "--pr", "874", "--kind", "workflow_run", "--json"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push({ kind: "pull_request" });
		hub.push({ kind: "workflow_run", conclusion: "failure" });
		const result = await waiting.done;

		// Assert
		expect(result.code).toBe(0);
		expect(result.lines()).toEqual([expect.objectContaining({ seq: 2, kind: "workflow_run" })]);
	});

	it("should skip jobs with other conclusions from the hub with --conclusion", async () => {
		// Arrange
		const waiting = cli(["wait", "--kind", "workflow_job", "--conclusion", "cancelled", "--json"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push({ kind: "workflow_job", conclusion: "success", runner: "GitHub Actions 5" });
		hub.push({ kind: "workflow_job", status: "queued" });
		hub.push({ kind: "workflow_job", conclusion: "cancelled" });
		const result = await waiting.done;

		// Assert
		expect(result.lines()).toEqual([expect.objectContaining({ seq: 3, conclusion: "cancelled" })]);
		expect(result.lines()[0]).not.toHaveProperty("runner");
	});

	it("should exit 124 when nothing matches in time", async () => {
		// Act
		const result = await cli(["wait", "--pr", "1", "--timeout", "50ms"]).done;

		// Assert
		expect(result.code).toBe(124);
		expect(result.stderr).toContain("no match within 50ms");
	});

	it("should find an event from before it started with --since", async () => {
		// Arrange
		hub.push({ prs: [7], at: new Date(Date.now() - 60_000).toISOString() });

		// Act
		const bySeq = await cli(["wait", "--pr", "7", "--since", "0", "--json"]).done;
		const byTime = await cli(["wait", "--pr", "7", "--since", "5m", "--json"]).done;
		const tooLate = await cli(["wait", "--pr", "7", "--since", "30s", "--timeout", "50ms"]).done;

		// Assert
		expect([bySeq.code, byTime.code, tooLate.code]).toEqual([0, 0, 124]);
	});
});

describe("a reset hub", () => {
	it("should still match its events when their seqs are below --since", async () => {
		// Arrange
		hub.push();
		hub.push();
		hub.push();
		const waiting = cli(["wait", "--pr", "9", "--since", "2", "--json"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.drop();
		hub.reset();
		hub.push({ prs: [9] });
		const result = await waiting.done;

		// Assert
		expect(result.lines()).toEqual([expect.objectContaining({ seq: 1, prs: [9] })]);
	});
});

describe("rly tail", () => {
	it("should print matching events as text until stopped", async () => {
		// Arrange
		const tailing = cli(["tail", "--repo", "cutenode/*", "--action", "completed"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push({ repo: "bnb/swipe", action: "completed" });
		hub.push({
			kind: "workflow_run",
			action: "completed",
			name: "CI",
			conclusion: "failure",
			url: "https://x",
		});
		await until(() => tailing.stdout().length > 0);
		tailing.stop();
		const result = await tailing.done;

		// Assert
		expect(result.code).toBe(0);
		expect(result.stdout).toBe(
			'#2 cutenode/nodevu workflow_run.completed pr 874 "CI" failure https://x\n',
		);
	});

	it("should print a resumed line after it reconnects", async () => {
		// Arrange
		const tailing = cli(["tail", "--json"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.drop();
		hub.push();
		await until(() => tailing.stdout().split("\n").length > 2);
		tailing.stop();
		const result = await tailing.done;

		// Assert
		expect(result.lines()).toEqual([
			expect.objectContaining({ seq: 1 }),
			expect.objectContaining({ kind: "resumed", from: 0, replayed: 1 }),
		]);
	});
});

describe("rly mirror", () => {
	it("should write all.jsonl, per-PR and per-branch files, and a resumed line after a drop", async () => {
		// Arrange
		const mirror = cli(["mirror", "--json"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push({ prs: [874], branch: "bnb/fix" });
		hub.push({ kind: "workflow_job", conclusion: "failure", prs: [], branch: "bnb/fix" });
		hub.drop();
		hub.push({ kind: "check_run", conclusion: "success", prs: [874] });
		await until(async () => (await eventsFile("all.jsonl")).includes("resumed"));
		mirror.stop();
		await mirror.done;

		// Assert
		expect(seqs(await eventsFile("all.jsonl"))).toEqual([1, 2, 3, "resumed"]);
		expect(seqs(await eventsFile("cutenode/nodevu/all.jsonl"))).toEqual([1, 2, 3, "resumed"]);
		expect(seqs(await eventsFile("cutenode/nodevu/pr-874.jsonl"))).toEqual([1]);
		expect(seqs(await eventsFile("cutenode/nodevu/branch-bnb%2Ffix.jsonl"))).toEqual([1, 2]);
	});

	it("should drop an event whose repo would leave its folder, and keep going", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push({ repo: "../../etc", branch: "a/../../b" });
		hub.push({ prs: [874], branch: "a/../../b" });
		await until(async () => (await eventsFile("all.jsonl")).length > 0);
		mirror.stop();
		await mirror.done;

		// Assert
		expect(seqs(await eventsFile("all.jsonl"))).toEqual([2]);
		expect(await readdir(join(home, "state"))).toEqual(["rly"]);
		expect(seqs(await eventsFile("cutenode/nodevu/branch-a%2F..%2F..%2Fb.jsonl"))).toEqual([2]);
	});

	it("should resume where the last mirror stopped", async () => {
		// Arrange
		const first = cli(["mirror"]);
		await until(() => hub.connections.length === 1);
		hub.push();
		await until(async () => (await eventsFile("all.jsonl")).length > 0);
		first.stop();
		await first.done;
		hub.push();

		// Act
		const second = cli(["mirror"]);
		await until(async () => (await eventsFile("all.jsonl")).includes("resumed"));
		second.stop();
		await second.done;

		// Assert
		expect(hub.connections).toEqual([null, 1]);
		expect(seqs(await eventsFile("all.jsonl"))).toEqual([1, 2, "resumed"]);
	});

	it("should feed a live tail from its files", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);
		const tailing = cli(["tail", "--json"]);
		await sleep(100);

		// Act
		hub.push();
		await until(() => tailing.stdout().length > 0);
		hub.drop();
		await until(() => tailing.stdout().includes("resumed"));
		tailing.stop();
		mirror.stop();
		const [result] = await Promise.all([tailing.done, mirror.done]);

		// Assert
		expect(result.lines()).toEqual([
			expect.objectContaining({ seq: 1 }),
			expect.objectContaining({ kind: "resumed", from: 1 }),
		]);
		// Both are the mirror's: its first connection and its reconnect.
		expect(hub.connections).toEqual([null, 1]);
	});

	it("should filter its files by --conclusion, keeping the runner", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);
		hub.push({ kind: "workflow_job", conclusion: "cancelled" });
		hub.push({ kind: "workflow_job", conclusion: "failure", runner: "GitHub Actions 5" });
		await until(async () => (await eventsFile("all.jsonl")).includes("failure"));

		// Act
		const result = await cli(["wait", "--conclusion", "failure", "--since", "0", "--json"]).done;
		mirror.stop();
		await mirror.done;

		// Assert
		expect(result.lines()).toEqual([
			expect.objectContaining({ seq: 2, conclusion: "failure", runner: "GitHub Actions 5" }),
		]);
		// The mirror's connection only: wait read the files.
		expect(hub.connections).toEqual([null]);
	});

	it("should send tail and wait to the hub when its files start too late", async () => {
		// Arrange
		hub.push({ prs: [1] });
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);
		hub.push({ prs: [2] });
		await until(async () => (await eventsFile("all.jsonl")).length > 0);

		// Act
		const result = await cli(["wait", "--pr", "1", "--since", "0", "--json"]).done;
		mirror.stop();
		await mirror.done;

		// Assert
		expect(result.lines()).toEqual([expect.objectContaining({ seq: 1 })]);
		expect(hub.connections).toEqual([null, 0]);
	});

	it("should move tail and wait to the hub when the mirror stops", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);
		const waiting = cli(["wait", "--pr", "99", "--json"]);
		await sleep(100);

		// Act
		mirror.stop();
		await mirror.done;
		hub.push({ prs: [99] });
		const result = await waiting.done;

		// Assert
		expect(result.lines()).toEqual([expect.objectContaining({ seq: 1, prs: [99] })]);
		expect(hub.connections).toEqual([null, 0]);
	});

	it("should leave tail and wait with another token to the hub", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		const result = await cli(["wait", "--json"], { RLY_TOKEN: "rly_other" }).done;
		mirror.stop();
		await mirror.done;

		// Assert
		expect(JSON.parse(result.stderr)).toMatchObject({ error: "the hub refused this token" });
	});

	it("should record a relative --dir as an absolute one", async () => {
		// Arrange
		const relativeDir = relative(process.cwd(), join(home, "elsewhere"));
		const mirror = cli(["mirror", "--dir", relativeDir]);
		await until(() => hub.connections.length === 1);

		// Act
		const state = JSON.parse(await readFile(join(home, "state/rly/mirror.json"), "utf8")) as {
			dir: string;
		};
		mirror.stop();
		await mirror.done;

		// Assert
		expect(state.dir).toBe(join(home, "elsewhere"));
	});

	it("should stop with an error when its lock is taken away", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		await rm(join(home, "state/rly/mirror.lock"), { recursive: true });
		const result = await mirror.done;

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("another mirror took over");
	});

	it("should keep writing when tidying fails", async () => {
		// Arrange
		await mkdir(join(home, "state/rly/events"), { recursive: true });
		await symlink(join(home, "nowhere"), join(home, "state/rly/events/broken.jsonl"));
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		hub.push();
		await until(async () => (await eventsFile("all.jsonl")).length > 0);
		mirror.stop();
		const result = await mirror.done;

		// Assert
		expect(result.code).toBe(0);
	});

	it("should pause on a full disk and catch up from the hub once there's room", async () => {
		// Arrange
		const full = fillableDisk();
		const mirror = cli(["mirror"], {}, full.disk);
		await until(() => hub.connections.length === 1);
		hub.push();
		// Saved once it's in every file, so the disk fills between events.
		await until(async () => (await savedSeq()) === 1);

		// Act
		full.fill();
		hub.push();
		await until(() => full.torn() !== "");
		hub.push();
		full.makeRoom();
		await until(async () => (await eventsFile("all.jsonl")).includes("resumed"));
		mirror.stop();
		const result = await mirror.done;

		// Assert
		expect(result.code).toBe(0);
		expect(result.stderr).toContain("disk full, paused until there's room");
		// The half line the full disk left is ended on its own line, so the next one is whole.
		const text = await eventsFile("all.jsonl");
		expect(seqs(text.replace(`${full.torn()}\n`, ""))).toEqual([1, 2, 3, "resumed"]);
		expect(hub.connections).toEqual([null, 1]);
	});

	it("should stop cleanly while paused on a full disk", async () => {
		// Arrange
		const full = fillableDisk();
		const mirror = cli(["mirror"], {}, full.disk);
		await until(() => hub.connections.length === 1);
		full.fill();
		hub.push();
		await until(() => full.torn() !== "");

		// Act
		mirror.stop();
		const result = await mirror.done;

		// Assert
		expect(result.code).toBe(0);
		expect(hub.connections).toEqual([null]);
	});

	it("should still stop on errors a full disk doesn't explain", async () => {
		// Act
		const result = await cli(["mirror"], { RLY_TOKEN: "rly_other" }, fillableDisk().disk).done;

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("the hub refused this token");
	});

	it("should skip lines repeated or torn by a mirror crash", async () => {
		// Arrange
		const dirs = { config: join(home, "config/rly"), state: join(home, "state/rly") };
		const release = await lockMirror(dirs, () => {});
		const dir = join(home, "state/rly/events");
		await writeMirrorState(dirs, { hub: hub.url, tokenHash: hashToken(goodToken), dir });
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "all.jsonl"),
			[pingLine(1), pingLine(2), pingLine(2), "{torn", pingLine(3), ""].join("\n"),
		);

		// Act
		const tailing = cli(["tail", "--since", "0", "--json"]);
		await until(() => tailing.stdout().split("\n").length > 3);
		tailing.stop();
		const result = await tailing.done;
		await release();

		// Assert
		expect(result.lines()).toEqual([1, 2, 3].map((seq) => expect.objectContaining({ seq })));
		expect(hub.connections).toEqual([]);
	});

	it("should ignore a mirror.json it can't read", async () => {
		// Arrange
		await mkdir(join(home, "state/rly"), { recursive: true });
		await writeFile(join(home, "state/rly/mirror.json"), "{half");
		hub.push({ prs: [3] });

		// Act
		const result = await cli(["wait", "--pr", "3", "--since", "0", "--json"]).done;

		// Assert
		expect(result.code).toBe(0);
	});

	it("should take over the lock of a mirror that died", async () => {
		// Arrange
		// What a mirror killed with SIGKILL leaves: a lock nobody has refreshed for a while.
		await mkdir(join(home, "state/rly/mirror.lock"), { recursive: true });
		const longAgo = new Date(Date.now() - 60_000);
		await utimes(join(home, "state/rly/mirror.lock"), longAgo, longAgo);

		// Act
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);
		mirror.stop();
		const result = await mirror.done;

		// Assert
		expect(result.code).toBe(0);
	});

	it("should refuse to run twice on one machine", async () => {
		// Arrange
		const first = cli(["mirror"]);
		await until(() => hub.connections.length === 1);

		// Act
		const second = await cli(["mirror"]).done;
		first.stop();
		await first.done;

		// Assert
		expect(second.code).toBe(1);
		expect(second.stderr).toContain("a mirror is already running");
	});

	it("should feed tail and wait from its files, so the machine keeps one connection", async () => {
		// Arrange
		const mirror = cli(["mirror"]);
		await until(() => hub.connections.length === 1);
		hub.push({ prs: [1] });
		await until(async () => (await eventsFile("all.jsonl")).length > 0);

		// Act
		const fromStart = await cli(["wait", "--pr", "1", "--since", "0", "--json"]).done;
		const waiting = cli(["wait", "--pr", "2", "--since", "1", "--json"]);
		// Either way the event is read: from the backlog, or followed after it. The pause makes it the second.
		await sleep(100);
		hub.push({ prs: [2] });
		const live = await waiting.done;
		mirror.stop();
		await mirror.done;

		// Assert
		expect(fromStart.lines()).toEqual([expect.objectContaining({ seq: 1 })]);
		expect(live.lines()).toEqual([expect.objectContaining({ seq: 2 })]);
		expect(hub.connections).toEqual([null]);
	});
});

describe.runIf(modesApply)("private state", () => {
	it("should tighten a state folder made before rly made it private, on any command", async () => {
		// Arrange
		await mkdir(join(home, "state/rly"), { recursive: true });
		await chmod(join(home, "state/rly"), 0o755);

		// Act
		await cli(["--help"]).done;

		// Assert
		expect(await modeOf(join(home, "state/rly"))).toBe(0o700);
	});

	it("should keep mirror.json and a --dir made before private", async () => {
		// Arrange
		const dir = join(home, "elsewhere");
		await mkdir(dir);
		await chmod(dir, 0o755);

		// Act
		const mirror = cli(["mirror", "--dir", dir]);
		await until(() => hub.connections.length === 1);
		mirror.stop();
		await mirror.done;

		// Assert
		expect(await modeOf(dir)).toBe(0o700);
		expect(await modeOf(join(home, "state/rly/mirror.json"))).toBe(0o600);
	});
});

describe("errors", () => {
	it("should still run when its state folder can't be made", async () => {
		// Arrange
		await writeFile(join(home, "state"), "a file, not a folder");

		// Act
		const result = await cli(["--help"]).done;

		// Assert
		expect(result.code).toBe(0);
	});

	it("should exit 1 when stopped before a match", async () => {
		// Arrange
		const waiting = cli(["wait", "--pr", "1"]);
		await until(() => hub.connections.length === 1);

		// Act
		waiting.stop();
		const result = await waiting.done;

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("stopped before a match");
	});

	it("should say how to configure a hub when there's none", async () => {
		// Act
		const result = await cli(["tail"], { RLY_HUB: "", RLY_TOKEN: "" }).done;

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("rly: no hub configured\nfix: Run `rly setup`");
	});

	it("should print errors as JSON with --json", async () => {
		// Act
		const result = await cli(["wait", "--json"], { RLY_TOKEN: "rly_wrong" }).done;

		// Assert
		expect(JSON.parse(result.stderr)).toEqual({
			error: "the hub refused this token",
			fix: expect.stringContaining("RLY_TOKEN=<token> rly setup --connect"),
		});
	});

	it("should describe list flags without printing their empty default", async () => {
		// Act
		const helps = await Promise.all(
			[
				["tail", "--help"],
				["setup", "--help"],
				["tokens", "add", "--help"],
			].map((argv) => cli(argv).done),
		);

		// Assert
		for (const help of helps) {
			expect(help.stdout).toContain("comma-separated or repeated");
			expect(help.stdout).not.toContain("(default: [])");
		}
	});

	it("should exit 2 on bad flags", async () => {
		// Act
		const badDuration = await cli(["wait", "--timeout", "soon"]).done;
		const unknownFlag = await cli(["tail", "--nope"]).done;
		const badPr = await cli(["tail", "--pr", "abc"]).done;
		const badSeq = await cli(["mirror", "--since", "10m"]).done;

		// Assert
		expect([badDuration.code, unknownFlag.code, badPr.code, badSeq.code]).toEqual([2, 2, 2, 2]);
	});

	it("should refuse a timeout longer than Node can wait", async () => {
		expect((await cli(["wait", "--timeout", "30d"]).done).code).toBe(2);
	});

	it("should keep stdout for events only, even with --json", async () => {
		// Act
		const result = await cli(["wait", "--pr", "1", "--timeout", "50ms", "--json"]).done;

		// Assert
		expect(result.stdout).toBe("");
		expect(JSON.parse(result.stderr)).toMatchObject({ timeout: true });
	});

	it("should list the exit codes in --help", async () => {
		// Act
		const result = await cli(["--help"]).done;

		// Assert
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("124  wait timed out");
	});
});

describe("config", () => {
	it("should read the hub and token from config.json, with flags winning", async () => {
		// Arrange
		await mkdir(join(home, "config/rly"), { recursive: true });
		await writeFile(
			join(home, "config/rly/config.json"),
			JSON.stringify({ hub: "http://127.0.0.1:1", token: goodToken }),
		);
		hub.push({ prs: [5] });

		// Act
		const result = await cli(["wait", "--hub", hub.url, "--since", "0", "--json"], {
			RLY_HUB: "",
			RLY_TOKEN: "",
		}).done;

		// Assert
		expect(result.code).toBe(0);
	});

	it("should name a broken config.json", async () => {
		// Arrange
		await mkdir(join(home, "config/rly"), { recursive: true });
		await writeFile(join(home, "config/rly/config.json"), JSON.stringify({ hub: "not a url" }));

		// Act
		const result = await cli(["tail"], { RLY_HUB: "", RLY_TOKEN: "" }).done;

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("config.json isn't a valid rly config");
	});
});

// Helpers

interface Result {
	code: number;
	stdout: string;
	stderr: string;
	lines(): unknown[];
}

function cli(argv: string[], env: Record<string, string> = {}, disk?: Disk) {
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
		exec: () => Promise.reject(new Error("these commands run no programs")),
		...(disk && { disk }),
	}).then((code): Result => ({
		code,
		stdout,
		stderr,
		lines: () =>
			stdout
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as unknown),
	}));
	return { done, stop: () => stop.abort(), stdout: () => stdout };
}

/**
 * The real disk until `fill()`. Then, like a disk with no room, a write gets half its line
 * out and fails with ENOSPC, and there's no free space until `makeRoom()`.
 */
function fillableDisk() {
	let full = false;
	let torn = "";
	const disk: Disk = {
		recheckMs: 10,
		free: async (path) => (full ? 0 : realDisk.free(path)),
		append: async (path, text) => {
			if (!full) return realDisk.append(path, text);
			torn = text.slice(0, text.length / 2);
			await realDisk.append(path, torn);
			throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		},
	};
	return {
		disk,
		fill: () => (full = true),
		makeRoom: () => (full = false),
		torn: () => torn,
	};
}

/** An event line as mirror writes it. */
function pingLine(seq: number): string {
	return JSON.stringify({
		seq,
		at: new Date().toISOString(),
		delivery: `d${seq}`,
		kind: "ping",
		prs: [],
	});
}

/** The seq the mirror last saved to mirror.json. */
async function savedSeq(): Promise<number | undefined> {
	const text = await readFile(join(home, "state/rly/mirror.json"), "utf8").catch(() => "{}");
	return (JSON.parse(text) as { seq?: number }).seq;
}

async function eventsFile(file: string): Promise<string> {
	return readFile(join(home, "state/rly/events", file), "utf8").catch(() => "");
}

function seqs(text: string): (number | string)[] {
	return text
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { seq: number; kind: string })
		.map((line) => (line.kind === "resumed" ? "resumed" : line.seq));
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 400; i += 1) {
		if (await condition()) return;
		await sleep(10);
	}
	throw new Error("timed out waiting for a condition");
}
