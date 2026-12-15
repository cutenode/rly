import { defineCommand } from "../command.ts";
import { diagnose, type Check } from "../doctor.ts";
import { exitCodes } from "../errors.ts";
import { parseDuration } from "../options.ts";

export default defineCommand<{ timeout: string }>({
	name: "doctor",
	summary: "check your setup and print a fix for each problem",
	configure: (command) =>
		command.option("--timeout <duration>", "how long to wait for the hub to answer", "15s"),
	async run(context, flags) {
		const report = await diagnose(context, parseDuration(flags.timeout));
		const hubs = [
			report.hubs.own && `your hub: ${report.hubs.own}\n`,
			report.hubs.reads && `reading from: ${report.hubs.reads}\n`,
		];
		context.output(report, [...hubs, ...report.checks.map(describe)].filter(Boolean).join(""));
		return report.ok ? exitCodes.ok : exitCodes.error;
	},
});

function describe(check: Check): string {
	// The JSON name stays "hook", which agents match on. People read "webhook".
	const label = check.name === "hook" ? "webhook" : check.name;
	const name = check.repo ? `${label} ${check.repo}` : label;
	const fix = check.fix ? `      fix: ${check.fix}\n` : "";
	return `${check.status.padEnd(5)} ${name}: ${check.detail}\n${fix}`;
}
