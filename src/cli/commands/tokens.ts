import { repoPatternPattern, tokenNamePattern } from "../../events/protocol.ts";
import { defineCommand, defineGroup } from "../command.ts";
import { CliError, exitCodes } from "../errors.ts";
import { listTokens, putToken, removeToken } from "../hub-api.ts";
import { ownerAdmin } from "../owner.ts";

function list(value: string, previous: string[]): string[] {
	return [
		...previous,
		...value
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean),
	];
}

function checkName(name: string): void {
	if (tokenNamePattern.test(name)) return;
	throw new CliError(`"${name}" can't be a token name`, {
		fix: "Use letters, digits, '.', '_' and '-', up to 64 characters",
		exitCode: exitCodes.usage,
	});
}

const add = defineCommand<{ repos: string[] }>({
	name: "add",
	summary: "create a token for a person or machine, shown once. An existing name gets a new token",
	configure: (command) =>
		command
			.argument("<name>", "who or what it's for, like a machine name")
			.requiredOption("--repos <repos>", "owner/name, owner/* or *, comma-separated", list, []),
	async run(context, flags, args) {
		// commander has already refused a missing <name>.
		const [name] = args as [string];
		checkName(name);
		if (flags.repos.length === 0) {
			throw new CliError("--repos is empty", {
				fix: "Use owner/name, owner/* or *",
				exitCode: exitCodes.usage,
			});
		}
		const bad = flags.repos.find((repo) => !repoPatternPattern.test(repo));
		if (bad !== undefined) {
			throw new CliError(`"${bad}" isn't a repo or an org`, {
				fix: "Use owner/name, owner/* or *",
				exitCode: exitCodes.usage,
			});
		}
		const admin = await ownerAdmin(context);
		const replaced = (await listTokens(admin)).some((token) => token.name === name);
		const issued = await putToken(admin, name, flags.repos);
		context.status({
			message: `${replaced ? "replaced" : "created"} token ${name} for ${issued.repos.join(", ")}, shown once. To join: RLY_TOKEN=<token> npx @cutenode/rly setup --connect ${admin.hub}`,
			replaced,
		});
		context.output(issued, `${issued.token}\n`);
		return exitCodes.ok;
	},
});

const rm = defineCommand({
	name: "rm",
	summary: "revoke a token and close its connections",
	configure: (command) => command.argument("<name>", "the token's name"),
	async run(context, _flags, args) {
		const [name] = args as [string];
		checkName(name);
		await removeToken(await ownerAdmin(context), name);
		context.status({ message: `revoked token ${name}`, revoked: name });
		return exitCodes.ok;
	},
});

const ls = defineCommand({
	name: "ls",
	summary: "list tokens: names, repos and when each was last used",
	configure: (command) => command,
	async run(context) {
		const tokens = await listTokens(await ownerAdmin(context));
		const rows = tokens.map(
			(token) => `${token.name}\t${token.repos.join(",")}\t${token.lastSeenAt ?? "never used"}\n`,
		);
		context.output(tokens, rows.join(""));
		return exitCodes.ok;
	},
});

export default defineGroup({
	name: "tokens",
	summary: "manage who can read your hub (owner only)",
	subcommands: [add, rm, ls],
});
