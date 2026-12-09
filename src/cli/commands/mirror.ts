import { join } from "node:path";
import { createLogger } from "evlog";
import { subscribe } from "../client.ts";
import { defineCommand } from "../command.ts";
import { CliError, exitCodes } from "../errors.ts";
import { resumedLine } from "../lines.ts";
import { appendLine, resumedTargets, targets, tidy } from "../mirror.ts";
import { lockMirror, readMirrorState, writeMirrorState } from "../state.ts";

const tidyEveryMs = 60 * 60 * 1000;

export default defineCommand<{ dir?: string; since?: string }>({
	name: "mirror",
	summary:
		"keep this machine's one connection and write events to per-PR, per-branch and all.jsonl files",
	configure: (command) =>
		command
			.option("--dir <path>", "where to write events (default: ~/.local/state/rly/events)")
			.option(
				"--since <seq>",
				"start after this seq instead of where the last mirror stopped; 0 backfills",
			),
	async run(context, flags) {
		const connection = await context.connection();
		const { dirs, io } = context;
		if (flags.since !== undefined && !/^\d+$/.test(flags.since)) {
			throw new CliError(`--since takes a seq, not "${flags.since}"`, {
				exitCode: exitCodes.usage,
			});
		}
		const release = await lockMirror(dirs, io.pid);
		const dir = flags.dir ?? join(dirs.state, "events");
		const saved = await readMirrorState(dirs);
		let seq =
			flags.since === undefined
				? saved?.hub === connection.hub
					? saved.seq
					: undefined
				: Number(flags.since);
		const save = () =>
			writeMirrorState(dirs, {
				pid: io.pid,
				hub: connection.hub,
				dir,
				...(seq === undefined ? {} : { seq }),
			});
		const tidyNow = async () => {
			const result = await tidy(dir, Date.now());
			createLogger({ mirror: { tidy: result, dir } }).emit();
		};
		const timer = setInterval(() => void tidyNow(), tidyEveryMs);
		try {
			await save();
			await tidyNow();
			for await (const item of subscribe({ ...connection, since: seq, signal: io.signal })) {
				if (item.type === "event") {
					const files = targets(item.event);
					if (!files || !(await appendLine(dir, files, item.event))) {
						// Never write outside the events folder, whatever the hub sends.
						const log = createLogger({ mirror: { dropped: item.event } });
						log.warn("dropped an event whose repo, org, PR or branch can't be a safe path");
						log.emit();
					}
					seq = item.event.seq;
					await save();
					continue;
				}
				// Everything up to the hub's newest seq is now written or not ours to see.
				seq = item.seq;
				await save();
				if (item.resumedFrom === undefined) {
					context.status({
						message: `connected to ${connection.hub} at #${item.seq}, writing ${dir}`,
						...item,
					});
					continue;
				}
				const resumed = resumedLine({ ...item, resumedFrom: item.resumedFrom });
				await appendLine(dir, await resumedTargets(dir, resumed), resumed);
				context.status({
					message: `resumed from #${item.resumedFrom}, replayed ${item.replayed}`,
					...resumed,
				});
			}
		} finally {
			clearInterval(timer);
			await release();
		}
		return exitCodes.ok;
	},
});
