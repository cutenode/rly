import { join, resolve } from "node:path";
import { createLogger } from "evlog";
import type { EventSummary } from "../../events/summary.ts";
import { subscribe } from "../client.ts";
import { defineCommand, type Context } from "../command.ts";
import { readConfig, resolveConnection } from "../config.ts";
import { CliError, exitCodes, type ExitCode } from "../errors.ts";
import { formatLine } from "../format.ts";
import { ensureMacOS, install, label, serviceLog, uninstall } from "../launchd.ts";
import { resumedLine } from "../lines.ts";
import {
	appendLine,
	disk,
	isDiskFull,
	resumedTargets,
	targets,
	tidy,
	waitForRoom,
} from "../mirror.ts";
import { makePrivateDir } from "../private.ts";
import { backfill } from "../prs/backfill.ts";
import { openStore } from "../prs/db.ts";
import { fold, foldedKinds, prune } from "../prs/fold.ts";
import { react } from "../prs/reactions.ts";
import { hookedRepos, syncAll } from "../prs/sync.ts";
import type { Transition } from "../prs/types.ts";
import { hashToken, lockMirror, readMirrorState, writeMirrorState } from "../state.ts";

const tidyEveryMs = 60 * 60 * 1000;

type MirrorFlags = { dir?: string; since?: string; install?: boolean; uninstall?: boolean };

export default defineCommand<MirrorFlags>({
	name: "mirror",
	summary: "keep one connection to the hub and write its events to files",
	configure: (command) =>
		command
			.option("--dir <path>", "where to write events (default: ~/.local/state/rly/events)")
			.option("--since <seq>", "start after this seq. 0 replays everything the hub has")
			.option("--install", "on macOS, have launchd run the mirror from login on and restart it")
			.option("--uninstall", "stop the launchd mirror and remove it"),
	async run(context, flags) {
		if (flags.install || flags.uninstall) return service(context, flags);
		const connection = await context.connection();
		const { dirs, io } = context;
		if (flags.since !== undefined && !/^\d+$/.test(flags.since)) {
			throw new CliError(`--since takes a seq, not "${flags.since}"`, {
				fix: "Use an event's seq, like 412, or 0 for everything the hub has",
				exitCode: exitCodes.usage,
			});
		}
		const lost = new AbortController();
		const release = await lockMirror(dirs, (error) => {
			log({ lockLost: String(error) });
			lost.abort();
		});
		const signal = AbortSignal.any([io.signal, lost.signal]);
		const dir = resolve(flags.dir ?? join(dirs.state, "events"));
		const using = io.disk ?? disk;
		const db = await openStore(dirs);
		// Runs config's `on` commands one at a time beside the stream, so a slow one never
		// holds up events. Config is read each time, so an edit needs no restart.
		let reacting = Promise.resolve();
		const reactTo = (transitions: readonly Transition[]) => {
			reacting = reacting.then(() =>
				readConfig(dirs)
					.then((config) => react(db, io, config, transitions))
					.then(
						() => undefined,
						(error: unknown) => log({ reactionFailed: String(error) }),
					),
			);
		};
		// tail and wait read the files, so a store that fails for any reason but a full disk
		// gets logged and left behind rather than stopping the mirror.
		const store = (event: EventSummary) => {
			if (!foldedKinds.has(event.kind)) return;
			try {
				const transition = fold(db, event);
				if (transition) {
					log({ transition, seq: event.seq });
					reactTo([transition]);
				}
			} catch (error) {
				if (isDiskFull(error)) throw error;
				log({ storeFailed: String(error), seq: event.seq });
			}
		};
		// Rereads open pull requests from GitHub when events may be gone. It runs beside the
		// stream, and a failure only gets logged: the next resync or `rly sync` catches up.
		let syncing = Promise.resolve();
		const resync = (why: string) => {
			syncing = syncing.then(() => syncOnce(why));
		};
		const syncOnce = (why: string) =>
			readConfig(dirs)
				.then((config) => syncAll(db, io, hookedRepos(db, config)))
				.then(
					(repos) => {
						log({ sync: { why, repos } });
						reactTo(repos.flatMap((repo) => repo.changed));
					},
					(error: unknown) => log({ syncFailed: String(error), why }),
				);
		const saved = await readMirrorState(dirs);
		const sameHub =
			saved?.hub === connection.hub && saved.tokenHash === hashToken(connection.token);
		let seq = flags.since === undefined ? (sameHub ? saved.seq : undefined) : Number(flags.since);
		let hubId = flags.since === undefined && sameHub ? saved.hubId : undefined;
		const save = () =>
			writeMirrorState(dirs, {
				hub: connection.hub,
				tokenHash: hashToken(connection.token),
				dir,
				...(seq === undefined ? {} : { seq }),
				...(hubId === undefined ? {} : { hubId }),
			});
		// Pruning the store rides along, so a failure there is logged like one in the files.
		const tidyNow = () =>
			tidy(dir, Date.now())
				.then((result) => ({ ...result, storeRows: prune(db, Date.now()) }))
				.then(
					(result) => log({ tidy: result, dir }),
					(error: unknown) => log({ tidyFailed: String(error), dir }),
				);
		const timer = setInterval(() => void tidyNow(), tidyEveryMs);
		const follow = async () => {
			await save();
			for await (const item of subscribe({ ...connection, since: seq, hubId, signal })) {
				if (item.type === "event") {
					const files = targets(item.event);
					if (!files || !(await appendLine(dir, files, item.event, using))) {
						// Never write outside the events folder, whatever the hub sends.
						log({ dropped: item.event, why: "its repo, org, PR or branch can't be a safe path" });
					} else {
						store(item.event);
					}
					seq = item.event.seq;
					await save();
					continue;
				}
				// Everything up to the hub's newest seq is now written or not ours to see.
				seq = item.seq;
				hubId = item.hubId;
				await save();
				if (item.resumedFrom === undefined) {
					context.status({
						message: `connected to ${connection.hub} at #${item.seq}, writing ${dir}`,
						...item,
					});
					continue;
				}
				const resumed = resumedLine({ ...item, resumedFrom: item.resumedFrom });
				await appendLine(dir, await resumedTargets(dir, resumed), resumed, using);
				if (resumed.missed || resumed.reset) resync(resumed.reset ? "reset" : "missed");
				context.status({
					message: formatLine(resumed),
					...resumed,
				});
			}
		};
		try {
			await makePrivateDir(dir);
			await tidyNow();
			const backfilled = await backfill(db, dir);
			if (backfilled !== undefined) {
				log({ backfilled, dir });
				// The files only reach back so far, so older open pull requests come from GitHub.
				resync("backfill");
			}
			while (!signal.aborted) {
				try {
					await follow();
				} catch (error) {
					if (!isDiskFull(error)) throw error;
					// The hub keeps what comes in meanwhile, so stop reading, wait for room, and
					// resume after the last seq written in full, as after any other drop.
					const pausedAt = Date.now();
					log({ diskFull: String(error), seq, dir });
					context.status({ message: "disk full, paused until there's room", seq });
					await waitForRoom(dir, signal, using);
					log({ diskRoom: { seq, pausedMs: Date.now() - pausedAt } });
					// Ends any line the full disk cut short.
					await tidyNow();
				}
			}
		} finally {
			clearInterval(timer);
			await syncing;
			await reacting;
			db.close();
			await release().catch(() => undefined);
		}
		if (lost.signal.aborted && !io.signal.aborted) {
			throw new CliError("another mirror took over", {
				why: "This one was paused for over 10s, often because the machine slept",
				fix: "Run `rly mirror` again if no other mirror is running",
			});
		}
		return exitCodes.ok;
	},
});

/** `--install` and `--uninstall`: the launchd job that keeps a mirror running. */
async function service(context: Context, flags: MirrorFlags): Promise<ExitCode> {
	const { dirs, io } = context;
	ensureMacOS(io);
	if (flags.uninstall) {
		const removed = await uninstall(io);
		context.output(
			{ uninstalled: removed, label },
			removed ? `stopped and removed ${label}\n` : "no launchd mirror was installed\n",
		);
		return exitCodes.ok;
	}
	// launchd starts the job without this shell's flags or RLY_* variables, so it reads config.json.
	const connection = resolveConnection({}, {}, await readConfig(dirs));
	const args = flags.dir === undefined ? [] : ["--dir", resolve(flags.dir)];
	const file = await install(io, dirs, args);
	const logFile = serviceLog(dirs);
	context.output(
		{ installed: file, label, hub: connection.hub, log: logFile },
		`launchd now runs the mirror for ${connection.hub} from login on, and restarts it if it stops.\nIts output goes to ${logFile}. Stop it with \`rly mirror --uninstall\`\n`,
	);
	return exitCodes.ok;
}

function log(fields: Record<string, unknown>): void {
	createLogger({ mirror: fields }).emit();
}
