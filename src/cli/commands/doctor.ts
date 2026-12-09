import { defineCommand } from "../command.ts";
import { diagnose, type Check } from "../doctor.ts";
import { exitCodes } from "../errors.ts";
import { parseDuration } from "../options.ts";

export default defineCommand<{ timeout: string }>({
	name: "doctor",
	summary:
		"check Cloudflare, the deploy, secrets, token, each hook and the mirror, and name each fix",
	configure: (command) =>
		command.option("--timeout <duration>", "how long to wait for the hub to say hello", "15s"),
	async run(context, flags) {
		const report = await diagnose(context, parseDuration(flags.timeout));
		const hubs = [
			report.hubs.own && `hub you own: ${report.hubs.own}\n`,
			report.hubs.reads && `hub this machine reads: ${report.hubs.reads}\n`,
		];
		context.output(report, [...hubs, ...report.checks.map(describe)].filter(Boolean).join(""));
		return report.ok ? exitCodes.ok : exitCodes.error;
	},
});

function describe(check: Check): string {
	const name = check.repo ? `${check.name} ${check.repo}` : check.name;
	const fix = check.fix ? `      fix: ${check.fix}\n` : "";
	return `${check.status.padEnd(5)} ${name}: ${check.detail}\n${fix}`;
}
