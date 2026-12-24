import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeHome, runCli, type CliHome } from "../../test/cli.ts";
import { goodToken, startFakeHub, type FakeHub } from "../../test/fake-hub.ts";
import { writeConfig, type Dirs } from "./config.ts";
import type { Report } from "./doctor.ts";
import { label } from "./launchd.ts";
import type { Exec } from "./proc.ts";
import { hashToken, lockMirror, writeMirrorState } from "./state.ts";

let hub: FakeHub;
let home: CliHome;
let dirs: Dirs;
let launchd: FakeLaunchd;

beforeEach(async () => {
	hub = await startFakeHub();
	home = await makeHome();
	dirs = { config: home.configDir, state: home.stateDir };
	await writeConfig(dirs, { hub: hub.url, token: goodToken });
	launchd = fakeLaunchd();
});

afterEach(async () => {
	await hub.close();
});

const plistPath = () => join(home.env.HOME ?? "", "Library", "LaunchAgents", `${label}.plist`);
const domain = `gui/${process.getuid?.() ?? 0}`;

const rly = (
	argv: string[],
	platform: NodeJS.Platform = "darwin",
	env: Record<string, string> = {},
) => runCli(argv, { home, exec: launchd.exec, platform, env });

describe("rly mirror --install", () => {
	it("should write a launchd job that runs this mirror at login and restarts it", async () => {
		// Act
		const result = await rly(
			["mirror", "--install", "--dir", "events & more", "--json"],
			"darwin",
			{
				PATH: "/opt/bin::/usr/bin:/opt/bin",
			},
		);

		// Assert
		expect(result.code).toBe(0);
		expect(result.json()).toMatchObject({ installed: plistPath(), label, hub: hub.url });
		const plist = await readFile(plistPath(), "utf8");
		expect(plist).toContain(`<key>Label</key><string>${label}</string>`);
		expect(plist).toContain(`<string>${process.execPath}</string>`);
		expect(plist).toMatch(/<string>[^<]*cli\/bin\.js<\/string><string>mirror<\/string>/);
		expect(plist).toContain("<string>--dir</string><string>");
		expect(plist).toContain("events &amp; more</string>");
		expect(plist).toContain("<key>RunAtLoad</key><true/>");
		expect(plist).toContain("<key>KeepAlive</key><true/>");
		expect(plist).toContain(
			`<key>PATH</key><string>${dirname(process.execPath)}:/opt/bin:/usr/bin</string>`,
		);
		expect(plist).toContain(`<key>XDG_STATE_HOME</key><string>${home.env.XDG_STATE_HOME}</string>`);
		expect(plist).toContain(
			`<key>XDG_CONFIG_HOME</key><string>${home.env.XDG_CONFIG_HOME}</string>`,
		);
		expect(launchd.calls).toEqual([
			["bootout", `${domain}/${label}`],
			["bootstrap", domain, plistPath()],
		]);
	});

	it("should refuse without a hub in config.json, which is all launchd's job can read", async () => {
		// Arrange
		const bare = await makeHome();

		// Act
		const result = await runCli(["mirror", "--install"], {
			home: bare,
			exec: launchd.exec,
			platform: "darwin",
			env: { RLY_HUB: hub.url, RLY_TOKEN: goodToken },
		});

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("no hub configured");
		expect(launchd.calls).toEqual([]);
	});

	it("should fail when launchd refuses the job", async () => {
		// Arrange
		launchd.refuse = "Bootstrap failed: 5: Input/output error";

		// Act
		const result = await rly(["mirror", "--install"]);

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("launchd refused the mirror's job");
		expect(result.stderr).toContain("Input/output error");
	});

	it("should only install on macOS", async () => {
		// Act
		const result = await rly(["mirror", "--install"], "linux");

		// Assert
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("only work on macOS");
		expect(result.stderr).toContain("systemd user service");
		await expect(stat(plistPath())).rejects.toThrow("ENOENT");
	});
});

describe("rly mirror --uninstall", () => {
	it("should stop the job and delete it", async () => {
		// Arrange
		await rly(["mirror", "--install"]);
		launchd.calls.length = 0;

		// Act
		const result = await rly(["mirror", "--uninstall", "--json"]);

		// Assert
		expect(result.json()).toEqual({ uninstalled: true, label });
		expect(launchd.calls).toEqual([["bootout", `${domain}/${label}`]]);
		await expect(stat(plistPath())).rejects.toThrow("ENOENT");
	});

	it("should say when there was nothing to remove", async () => {
		// Act
		const result = await rly(["mirror", "--uninstall"]);

		// Assert
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("no launchd mirror was installed\n");
	});
});

const mirrorCheck = async () => {
	const result = await rly(["doctor", "--json"]);
	return { code: result.code, check: result.json<Report>().checks.at(-1) };
};

const runMirror = async () => {
	const unlock = await lockMirror(dirs, () => undefined);
	await writeMirrorState(dirs, {
		hub: hub.url,
		tokenHash: hashToken(goodToken),
		dir: home.stateDir,
		seq: 7,
	});
	return unlock;
};

describe("rly doctor's mirror check on macOS", () => {
	it("should warn when a mirror runs but nothing restarts it", async () => {
		// Arrange
		const unlock = await runMirror();

		// Act
		const { check } = await mirrorCheck();
		await unlock();

		// Assert
		expect(check).toMatchObject({
			name: "mirror",
			status: "warn",
			detail: "running, at #7, but nothing restarts it after a crash or reboot",
			fix: "Stop it, then run `rly mirror --install` so launchd keeps it running",
		});
	});

	it("should pass a mirror launchd runs", async () => {
		// Arrange
		await rly(["mirror", "--install"]);
		const unlock = await runMirror();

		// Act
		const { check } = await mirrorCheck();
		await unlock();

		// Assert
		expect(check).toMatchObject({ status: "ok", detail: "running under launchd, at #7" });
	});

	it("should fail when launchd's mirror isn't connected", async () => {
		// Arrange
		await rly(["mirror", "--install"]);
		launchd.lastExit = "1";

		// Act
		const { code, check } = await mirrorCheck();

		// Assert
		expect(code).toBe(1);
		expect(check).toMatchObject({
			status: "fail",
			detail: "no mirror running: launchd's job isn't connected (last exit code 1)",
			fix: `Read ${join(home.stateDir, "mirror.log")}, then run \`rly mirror --install\` again`,
		});
	});

	it("should say so when launchd doesn't give the last exit code", async () => {
		// Arrange
		await rly(["mirror", "--install"]);
		launchd.lastExit = undefined;

		// Act
		const { check } = await mirrorCheck();

		// Assert
		expect(check).toMatchObject({
			status: "fail",
			detail: "no mirror running: launchd's job isn't connected (last exit code unknown)",
		});
	});

	it("should fail when the job is installed but launchd hasn't loaded it", async () => {
		// Arrange
		await mkdir(join(plistPath(), ".."), { recursive: true });
		await writeFile(plistPath(), "");

		// Act
		const { check } = await mirrorCheck();

		// Assert
		expect(check).toMatchObject({
			status: "fail",
			detail: "no mirror running: launchd's job is installed but not loaded",
		});
	});

	it("should point at --install when no mirror runs", async () => {
		// Act
		const { check } = await mirrorCheck();

		// Assert
		expect(check).toMatchObject({
			status: "warn",
			fix: "Run `rly mirror --install` so launchd keeps it running",
		});
	});
});

interface FakeLaunchd {
	exec: Exec;
	/** Each launchctl call's arguments. Prints aren't kept. */
	calls: string[][];
	/** Makes bootstrap fail with this on stderr. */
	refuse?: string;
	/** What print reports as the last exit code, like launchctl's `(never exited)`. */
	lastExit: string | undefined;
}

/** launchctl as rly runs it: bootstrap loads a plist, bootout unloads it, print describes it. */
function fakeLaunchd(): FakeLaunchd {
	let loaded = false;
	const fake: FakeLaunchd = {
		calls: [],
		lastExit: "(never exited)",
		exec: async (program, args) => {
			if (program !== "launchctl")
				return { code: 127, stdout: "", stderr: `${program}: not found` };
			const [verb] = args;
			if (verb === "print") {
				return loaded
					? {
							code: 0,
							stdout: `${args[1]} = {\n\tstate = waiting\n${fake.lastExit === undefined ? "" : `\tlast exit code = ${fake.lastExit}\n`}}\n`,
							stderr: "",
						}
					: { code: 113, stdout: "", stderr: `Could not find service "${label}"` };
			}
			fake.calls.push([...args]);
			if (verb === "bootout") {
				const was = loaded;
				loaded = false;
				return { code: was ? 0 : 3, stdout: "", stderr: was ? "" : "No such process" };
			}
			if (fake.refuse) return { code: 5, stdout: "", stderr: fake.refuse };
			loaded = true;
			return { code: 0, stdout: "", stderr: "" };
		},
	};
	return fake;
}
