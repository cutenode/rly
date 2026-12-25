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

/**
 * Collects a flag that takes a comma-separated list or repeats. The default lives here, not
 * in commander, so --help doesn't print "(default: [])".
 */
export function list(value: string, previous: string[] = []): string[] {
	return [
		...previous,
		...value
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean),
	];
}

function numbers(value: string, previous: number[] = []): number[] {
	return [
		...previous,
		...list(value).map((part) => {
			if (!/^\d+$/.test(part)) {
				throw new CliError(`"${part}" isn't a pull request number`, {
					exitCode: exitCodes.usage,
				});
			}
			return Number(part);
		}),
	];
}

/** The filter flags tail and wait share. Each takes a comma-separated list or repeats. */
export function addFilterOptions(command: Command): Command {
	return command
		.option("--repo <pattern>", "owner/name, owner/* or *, comma-separated or repeated", list)
		.option("--pr <number>", "pull request numbers, comma-separated or repeated", numbers)
		.option("--kind <kind>", "GitHub events, like workflow_run, comma-separated or repeated", list)
		.option("--action <action>", "event actions, like completed, comma-separated or repeated", list)
		.option(
			"--conclusion <conclusion>",
			"conclusions, like failure or cancelled, comma-separated or repeated",
			list,
		)
		.option("--since <seq|duration>", "start earlier: after a seq, or a duration back, like 10m");
}

export interface FilterFlags {
	repo?: string[];
	pr?: number[];
	kind?: string[];
	action?: string[];
	conclusion?: string[];
	since?: string;
}

export function filterFrom(flags: FilterFlags): EventFilter {
	return {
		repos: flags.repo ?? [],
		prs: flags.pr ?? [],
		kinds: flags.kind ?? [],
		actions: flags.action ?? [],
		conclusions: flags.conclusion ?? [],
	};
}
