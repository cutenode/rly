// The real hub for CLI tests: the bundle in dist/hub that `rly setup` deploys, run by
// Miniflare on a local port. test/build.ts builds it before the tests start.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

export interface RealHub {
	url: string;
	/** Restarts the hub with these secrets, as `wrangler secret bulk` would. Storage survives. */
	setSecrets(secrets: Record<string, string>): Promise<void>;
	dispose(): Promise<void>;
}

export async function startRealHub(
	secrets: Record<string, string> = {},
	port = 0,
): Promise<RealHub> {
	const persist = await mkdtemp(join(tmpdir(), "rly-hub-"));
	const options = (bindings: Record<string, string>, listenOn: number) => ({
		...convertV4MiniflareOptions({
			modules: true,
			scriptPath: "dist/hub/worker.js",
			compatibilityDate: "2026-12-01",
			durableObjects: { HUB: { className: "RlyHub", useSQLite: true } },
			bindings,
			durableObjectsPersist: persist,
			port: listenOn,
			// Miniflare would download request.cf data from Cloudflare otherwise.
			cf: false,
		}),
		handleStructuredLogs: () => undefined,
	});
	const miniflare = new Miniflare(options(secrets, port));
	const listening = Number((await miniflare.ready).port);
	return {
		url: `http://127.0.0.1:${listening}`,
		async setSecrets(next) {
			await miniflare.setOptions(options(next, listening));
			await miniflare.ready;
		},
		dispose: () => miniflare.dispose(),
	};
}
