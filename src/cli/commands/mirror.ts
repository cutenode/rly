import { join, resolve } from "node:path";
import { createLogger } from "evlog";
import { subscribe } from "../client.ts";
import { defineCommand } from "../command.ts";
import { CliError, exitCodes } from "../errors.ts";
import { resumedLine } from "../lines.ts";
import { appendLine, resumedTargets, targets, tidy } from "../mirror.ts";
import { makePrivateDir } from "../private.ts";
import { hashToken, lockMirror, readMirrorState, writeMirrorState } from "../state.ts";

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
		const lost = new AbortController();
		const release = await lockMirror(dirs, (error) => {
			log({ lockLost: String(error) });
			lost.abort();
		});
		const signal = AbortSignal.any([io.signal, lost.signal]);
		const dir = resolve(flags.dir ?? join(dirs.state, "events"));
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
		const tidyNow = () =>
			tidy(dir, Date.now()).then(
				(result) => log({ tidy: result, dir }),
				(error: unknown) => log({ tidyFailed: String(error), dir }),
			);
		const timer = setInterval(() => void tidyNow(), tidyEveryMs);
		try {
			await makePrivateDir(dir);
			await save();
			await tidyNow();
			for await (const item of subscribe({ ...connection, since: seq, hubId, signal })) {
				if (item.type === "event") {
					const files = targets(item.event);
					if (!files || !(await appendLine(dir, files, item.event))) {
						// Never write outside the events folder, whatever the hub sends.
						log({ dropped: item.event, why: "its repo, org, PR or branch can't be a safe path" });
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
				await appendLine(dir, await resumedTargets(dir, resumed), resumed);
				context.status({
					message: `resumed from #${item.resumedFrom}, replayed ${item.replayed}`,
					...resumed,
				});
			}
		} finally {
			clearInterval(timer);
			await release().catch(() => undefined);
		}
		if (lost.signal.aborted && !io.signal.aborted) {
			throw new CliError("lost the mirror lock", {
				why: "Another mirror took it, usually after this one was stopped for longer than 10s",
				fix: "Run rly mirror again if no other mirror is running",
			});
		}
		return exitCodes.ok;
	},
});

function log(fields: Record<string, unknown>): void {
	createLogger({ mirror: fields }).emit();
}
