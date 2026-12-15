import { defineCommand } from "../command.ts";
import { joinFix } from "../config.ts";
import { CliError, exitCodes } from "../errors.ts";
import { parseDuration } from "../options.ts";
import { connect, setupOwner, type HookOutcome } from "../setup.ts";
import { wranglerCommand } from "../wrangler.ts";

interface SetupFlags {
	repos: string[];
	yes?: boolean;
	name?: string;
	accountId?: string;
	connect?: string;
	timeout: string;
}

function list(value: string, previous: string[]): string[] {
	return [
		...previous,
		...value
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean),
	];
}

export default defineCommand<SetupFlags>({
	name: "setup",
	summary: "deploy your hub and add its webhooks, or join a hub with --connect",
	configure: (command) =>
		command
			.option(
				"--repos <repos>",
				"repos (owner/name) and orgs (owner/*) to add webhooks to, comma-separated or repeated",
				list,
				[],
			)
			.option("--yes", "deploy without confirming. Pass --repos the first time")
			.option("--name <worker>", "the Worker's name, the first part of its URL (default: rly)")
			.option("--account-id <id>", "the Cloudflare account, when wrangler can see more than one")
			.option(
				"--connect <url>",
				"join this hub instead of deploying one. Put its token in RLY_TOKEN",
			)
			.option(
				"--timeout <duration>",
				"how long to wait for the hub, its secrets and the pings",
				"60s",
			)
			.addHelpText(
				"after",
				`\nCloudflare: sign in with \`${wranglerCommand} login\`, or set CLOUDFLARE_API_TOKEN.\nGitHub: sign in to \`gh\` as an admin of each repo. Org webhooks also need the admin:org_hook scope.`,
			),
	async run(context, flags) {
		if (flags.connect !== undefined) {
			const token = context.globals.token || context.io.env.RLY_TOKEN;
			if (!token) {
				throw new CliError("--connect needs a token", {
					fix: joinFix,
					exitCode: exitCodes.usage,
				});
			}
			const joined = await connect(
				context,
				{ hub: flags.connect.replace(/\/+$/, ""), token },
				parseDuration(flags.timeout),
			);
			const kept = joined.ownHub
				? `. \`rly tokens\` still manages your hub at ${joined.ownHub}`
				: "";
			context.output(joined, `joined ${joined.hub}, saved to ${joined.config}${kept}\n`);
			return exitCodes.ok;
		}
		const result = await setupOwner(context, {
			repos: flags.repos,
			yes: flags.yes === true,
			timeoutMs: parseDuration(flags.timeout),
			...(flags.name !== undefined && { name: flags.name }),
			...(flags.accountId !== undefined && { accountId: flags.accountId }),
		});
		context.output(result, `${result.hub}\n${result.hooks.map(describe).join("\n")}\n`);
		const allGood = result.hooks.every(
			(hook) => hook.status !== "failed" && hook.ping === "received",
		);
		return allGood ? exitCodes.ok : exitCodes.error;
	},
});

function describe(hook: HookOutcome): string {
	if (hook.status === "failed")
		return `${hook.repo}: ${hook.error}${hook.fix ? `\n  fix: ${hook.fix}` : ""}`;
	const fixed = hook.drift.length > 0 ? ` (fixed ${hook.drift.join(", ")})` : "";
	return `${hook.repo}: webhook ${hook.id} ${hook.status}${fixed}, ping ${hook.ping}${hook.ping === "missed" ? "\n  fix: Run `rly doctor`" : ""}`;
}
