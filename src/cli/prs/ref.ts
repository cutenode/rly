import { CliError, exitCodes } from "../errors.ts";

export interface PrRef {
	repo: string;
	number: number;
}

const refPattern = /^([\w.-]+\/[\w.-]+)#(\d+)$/;

/** `owner/name#874`. */
export function parsePrRef(text: string): PrRef {
	const match = refPattern.exec(text);
	if (!match?.[1] || !match[2]) {
		throw new CliError(`"${text}" isn't a pull request`, {
			fix: "Name it as owner/name#number, like cutenode/rly#12",
			exitCode: exitCodes.usage,
		});
	}
	return { repo: match[1], number: Number(match[2]) };
}
