import type { Context } from "../command.ts";
import { runningMirror } from "../state.ts";

/** The store only moves while a mirror runs. Says so on stderr when none is. */
export async function warnIfStale(context: Context): Promise<void> {
	const mirror = await context.connection().then(
		(connection) => runningMirror(context.dirs, connection),
		() => undefined,
	);
	if (mirror) return;
	context.status({
		message:
			"no mirror is running, so this may be out of date. Start `rly mirror`, or run `rly sync`",
		stale: true,
	});
}
