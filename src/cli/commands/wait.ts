import { matchesFilter } from "../../events/filter.ts";
import { defineCommand } from "../command.ts";
import { CliError, exitCodes } from "../errors.ts";
import { isResumed } from "../lines.ts";
import {
	addFilterOptions,
	filterFrom,
	parseDuration,
	parseSince,
	type FilterFlags,
} from "../options.ts";
import { lines } from "../source.ts";

export default defineCommand<FilterFlags & { timeout: string }>({
	name: "wait",
	summary: "wait for the first matching event, print it and exit 0, or exit 124 at the timeout",
	configure: (command) =>
		addFilterOptions(command).option("--timeout <duration>", "give up after this long", "30m"),
	async run(context, flags) {
		const filter = filterFrom(flags);
		const timeoutMs = parseDuration(flags.timeout);
		// Node timers can't wait longer than this, about 24.8 days.
		if (timeoutMs > 2_147_483_647) {
			throw new CliError("--timeout can be at most 24d", { exitCode: exitCodes.usage });
		}
		const done = new AbortController();
		const signal = AbortSignal.any([
			context.io.signal,
			done.signal,
			AbortSignal.timeout(timeoutMs),
		]);
		const source = lines({
			connection: await context.connection(),
			dirs: context.dirs,
			since: flags.since === undefined ? undefined : parseSince(flags.since),
			signal,
		});
		try {
			for await (const line of source) {
				if (isResumed(line) || !matchesFilter(filter, line)) continue;
				context.print(line);
				return exitCodes.ok;
			}
		} finally {
			done.abort();
		}
		if (context.io.signal.aborted) throw new CliError("stopped before a match");
		context.status({ message: `no match within ${flags.timeout}`, timeout: true });
		return exitCodes.timeout;
	},
});
