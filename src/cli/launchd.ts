import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Io } from "./command.ts";
import { homeFrom, type Dirs } from "./config.ts";
import { CliError } from "./errors.ts";
import { tail } from "./proc.ts";

/** The launchd job that keeps `rly mirror` running on macOS. */
export const label = "com.github.cutenode.rly.mirror";

/** Where launchd's job writes the mirror's stdout and stderr. */
export const serviceLog = (dirs: Dirs) => join(dirs.state, "mirror.log");

const bin = fileURLToPath(new URL("bin.js", import.meta.url));

export function plistFile(env: NodeJS.ProcessEnv): string {
	return join(homeFrom(env), "Library", "LaunchAgents", `${label}.plist`);
}

const domain = () => `gui/${userInfo().uid}`;

const exists = (file: string) =>
	stat(file).then(
		() => true,
		() => false,
	);

/** Throws on any platform but macOS, the only one rly installs a service on. */
export function ensureMacOS(io: Io): void {
	if (io.platform === "darwin") return;
	throw new CliError("--install and --uninstall only work on macOS", {
		fix: "Run `rly mirror` under your init system instead, like a systemd user service with Restart=always",
	});
}

const escape = (text: string) =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const string = (text: string) => `<string>${escape(text)}</string>`;

/**
 * The job: start at login, restart whenever it exits, ten seconds apart at most. PATH keeps
 * this node first, so gh and config's `on` commands resolve as they do in this shell, and
 * the XDG folders pin it to this config and state, which launchd's bare environment wouldn't.
 */
export function plist(io: Io, dirs: Dirs, args: readonly string[]): string {
	const path = [dirname(process.execPath), ...(io.env.PATH ?? "").split(delimiter)]
		.filter((entry, index, all) => entry && all.indexOf(entry) === index)
		.join(delimiter);
	const env = {
		PATH: path,
		XDG_CONFIG_HOME: dirname(dirs.config),
		XDG_STATE_HOME: dirname(dirs.state),
	};
	const log = serviceLog(dirs);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>${string(label)}
	<key>ProgramArguments</key>
	<array>${[process.execPath, bin, "mirror", ...args].map(string).join("")}</array>
	<key>EnvironmentVariables</key>
	<dict>${Object.entries(env)
		.map(([key, value]) => `<key>${escape(key)}</key>${string(value)}`)
		.join("")}</dict>
	<key>WorkingDirectory</key>${string(dirs.state)}
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>StandardOutPath</key>${string(log)}
	<key>StandardErrorPath</key>${string(log)}
</dict>
</plist>
`;
}

/** Writes the job and has launchd start it, replacing any earlier one. Returns the plist's path. */
export async function install(io: Io, dirs: Dirs, args: readonly string[]): Promise<string> {
	const file = plistFile(io.env);
	await mkdir(dirname(file), { recursive: true });
	// Stops a job from an earlier install. Failing only means none was loaded.
	await launchctl(io, ["bootout", `${domain()}/${label}`]);
	await writeFile(file, plist(io, dirs, args), { mode: 0o644 });
	const loaded = await launchctl(io, ["bootstrap", domain(), file]);
	if (loaded.code !== 0) {
		throw new CliError("launchd refused the mirror's job", {
			why: tail(loaded),
			fix: `Check ${file}, then run \`rly mirror --install\` again`,
		});
	}
	return file;
}

/** Stops the job and deletes it. Returns false when there was none. */
export async function uninstall(io: Io): Promise<boolean> {
	const file = plistFile(io.env);
	const existed = await exists(file);
	await launchctl(io, ["bootout", `${domain()}/${label}`]);
	await rm(file, { force: true });
	return existed;
}

export interface ServiceState {
	/** The plist is in ~/Library/LaunchAgents. */
	installed: boolean;
	/** launchd has the job loaded. */
	loaded: boolean;
	/** launchd's words for how it last ended, like `1` or `(never exited)`. */
	lastExit?: string;
}

/** What launchd knows of the job. Undefined on platforms rly installs no service on. */
export async function serviceState(io: Io): Promise<ServiceState | undefined> {
	if (io.platform !== "darwin") return undefined;
	const installed = await exists(plistFile(io.env));
	const printed = await launchctl(io, ["print", `${domain()}/${label}`]);
	if (printed.code !== 0) return { installed, loaded: false };
	const lastExit = /^\tlast exit code = (.+)$/m.exec(printed.stdout)?.[1];
	return {
		installed,
		loaded: true,
		...(lastExit && { lastExit }),
	};
}

const launchctl = (io: Io, args: string[]) => io.exec("launchctl", args, { cwd: "/", env: io.env });
