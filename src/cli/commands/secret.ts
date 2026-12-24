import { secretNamePattern, tokenNamePattern } from "../../events/protocol.ts";
import { decrypt, encrypt, findIdentity, githubKeys } from "../age.ts";
import { defineCommand, defineGroup } from "../command.ts";
import { readConfig } from "../config.ts";
import { CliError, exitCodes } from "../errors.ts";
import { fetchOwnSecret, listGrants, listOwnSecrets, putGrant, removeGrant } from "../hub-api.ts";
import { ownerAdmin } from "../owner.ts";

function checkNames(user: string | undefined, name: string): void {
	const bad =
		user !== undefined && !tokenNamePattern.test(user)
			? user
			: secretNamePattern.test(name)
				? undefined
				: name;
	if (bad === undefined) return;
	throw new CliError(`"${bad}" can't be a user or secret name`, {
		fix: "Use letters, digits, '.', '_' and '-', up to 64 characters",
		exitCode: exitCodes.usage,
	});
}

const grant = defineCommand({
	name: "grant",
	summary: "encrypt a secret from stdin to a GitHub user's SSH keys and keep it on the hub",
	configure: (command) =>
		command
			.argument("<user>", "their GitHub login, which their rly token must be named for")
			.argument("<name>", "what to call the secret, like sccache"),
	async run(context, _flags, args) {
		const [user, name] = args as [string, string];
		checkNames(user, name);
		const { io } = context;
		if (!io.stdin) {
			throw new CliError("pipe the secret in", {
				why: "rly reads it from stdin, so it never shows on screen or in your shell history",
				fix: `Run \`pbpaste | rly secret grant ${user} ${name}\`, or \`rly secret grant ${user} ${name} < file\``,
				exitCode: exitCodes.usage,
			});
		}
		const admin = await ownerAdmin(context);
		// One trailing newline is from echo or the file, not the secret.
		const value = (await io.stdin()).replace(/\r?\n$/, "");
		if (value === "") {
			throw new CliError("stdin was empty", {
				fix: `Pipe the secret in: \`pbpaste | rly secret grant ${user} ${name}\``,
				exitCode: exitCodes.usage,
			});
		}
		const keys = await githubKeys(io, user);
		const granted = await putGrant(admin, user, name, {
			ciphertext: await encrypt(io, keys, value),
			keys: keys.map((key) => key.id),
		});
		const changed = granted.keysChanged ? ", and their keys changed since the last grant" : "";
		context.status({
			message: `${granted.replaced ? "replaced" : "granted"} ${name} for ${user}, encrypted to ${keys.length} SSH key${keys.length === 1 ? "" : "s"}${changed}. They read it with \`rly secret get ${name}\``,
			...granted,
		});
		return exitCodes.ok;
	},
});

const get = defineCommand<{ identity?: string }>({
	name: "get",
	summary: "print a secret granted to you, decrypted with your SSH key",
	configure: (command) =>
		command
			.argument("<name>", "the secret's name, from `rly secret list`")
			.option(
				"--identity <file>",
				"the SSH private key to decrypt with (default ~/.ssh/id_ed25519, then ~/.ssh/id_rsa)",
			),
	async run(context, flags, args) {
		const [name] = args as [string];
		checkNames(undefined, name);
		const connection = await context.connection();
		const identity = await findIdentity(context.io, flags.identity);
		const value = await decrypt(context.io, identity, await fetchOwnSecret(connection, name));
		context.output({ name, value }, value);
		return exitCodes.ok;
	},
});

const list = defineCommand({
	name: "list",
	summary: "list grants: every user's on the hub's machine, else your own",
	configure: (command) => command,
	async run(context) {
		const owner = (await readConfig(context.dirs)).owner !== undefined;
		const secrets = owner
			? await listGrants(await ownerAdmin(context))
			: await listOwnSecrets(await context.connection());
		const rows = secrets.map(
			(secret) =>
				`${secret.user}\t${secret.name}\tgranted ${secret.grantedAt}\t${secret.fetchedAt ? `fetched ${secret.fetchedAt}` : "never fetched"}\n`,
		);
		context.output(secrets, rows.join(""));
		return exitCodes.ok;
	},
});

const revoke = defineCommand({
	name: "revoke",
	summary: "delete a user's secret from the hub. It doesn't rotate the value",
	configure: (command) =>
		command.argument("<user>", "their GitHub login").argument("<name>", "the secret's name"),
	async run(context, _flags, args) {
		const [user, name] = args as [string, string];
		checkNames(user, name);
		await removeGrant(await ownerAdmin(context), user, name);
		context.status({
			message: `deleted ${name} for ${user}. They may still have the value: rotate it where it was issued`,
			revoked: { user, name },
		});
		return exitCodes.ok;
	},
});

export default defineGroup({
	name: "secret",
	summary: "give a GitHub user a secret only their SSH key can open",
	subcommands: [grant, get, list, revoke],
});
