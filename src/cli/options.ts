import type { Command } from "commander";
import type { EventFilter } from "../events/filter.ts";
import { CliError, exitCodes } from "./errors.ts";

/** Where a stream starts: after a seq, or at a time. */
export type Since = { seq: number } | { atMs: number };

const durationPattern = /^(\d+)(ms|s|m|h|d)$/;
const unitMs = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function parseDuration(text: string): number {
	const match = durationPattern.exec(text);
	if (!match) {
		throw new CliError(`"${text}" isn't a duration`, {
			fix: "Use a number with ms, s, m, h or d, like 90s or 10m",
			exitCode: exitCodes.usage,
		});
	}
	const [, amount, unit] = match;
	return Number(amount) * unitMs[unit as keyof typeof unitMs];
}

/** A seq (`412`) or how far back to go (`10m`). */
export function parseSince(text: string, now = Date.now()): Since {
	return /^\d+$/.test(text) ? { seq: Number(text) } : { atMs: now - parseDuration(text) };
}

function list(value: string, previous: string[]): string[] {
	return [...previous, ...value.split(",").filter(Boolean)];
}

function numbers(value: string, previous: number[]): number[] {
	return [
		...previous,
		...value
			.split(",")
			.filter(Boolean)
			.map((part) => {
				if (!/^\d+$/.test(part)) {
					throw new CliError(`"${part}" isn't a pull request number`, {
						exitCode: exitCodes.usage,
					});
				}
				return Number(part);
			}),
	];
}

/** The filter flags tail and wait share. Each takes a comma list or repeats. */
export function addFilterOptions(command: Command): Command {
	return command
		.option("--repo <pattern>", "owner/name, owner/* or *", list, [])
		.option("--pr <number>", "pull request number", numbers, [])
		.option("--kind <kind>", "GitHub event, like workflow_run", list, [])
		.option("--action <action>", "event action, like completed", list, [])
		.option("--since <seq|duration>", "also replay earlier events: after a seq, or the last 10m");
}

export interface FilterFlags {
	repo: string[];
	pr: number[];
	kind: string[];
	action: string[];
	since?: string;
}

export function filterFrom(flags: FilterFlags): EventFilter {
	return { repos: flags.repo, prs: flags.pr, kinds: flags.kind, actions: flags.action };
}
