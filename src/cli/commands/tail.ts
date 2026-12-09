import { matchesFilter } from "../../events/filter.ts";
import { defineCommand } from "../command.ts";
import { exitCodes } from "../errors.ts";
import { isResumed } from "../lines.ts";
import { addFilterOptions, filterFrom, parseSince, type FilterFlags } from "../options.ts";
import { lines } from "../source.ts";

export default defineCommand<FilterFlags>({
	name: "tail",
	summary: "print matching events as they arrive, until stopped",
	configure: addFilterOptions,
	async run(context, flags) {
		const filter = filterFrom(flags);
		const source = lines({
			connection: await context.connection(),
			dirs: context.dirs,
			since: flags.since === undefined ? undefined : parseSince(flags.since),
			signal: context.io.signal,
		});
		for await (const line of source) {
			if (isResumed(line) || matchesFilter(filter, line)) context.print(line);
		}
		return exitCodes.ok;
	},
});
