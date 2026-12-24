import { tmpdir } from "node:os";
import { join } from "node:path";
import { stat } from "node:fs/promises";
import type { Io } from "./command.ts";
import { homeFrom } from "./config.ts";
import { CliError } from "./errors.ts";
import { runGh } from "./github.ts";
import { tail, type ProcResult } from "./proc.ts";

/** A GitHub SSH key age can encrypt to. */
export interface SshKey {
	id: number;
	key: string;
}

// age takes these as recipients. It refuses ECDSA and security keys (sk-...), so they're skipped.
const ageKeyTypes = ["ssh-ed25519", "ssh-rsa"];

/** The user's GitHub SSH keys that age can encrypt to, read fresh each time. */
export async function githubKeys(io: Io, user: string): Promise<SshKey[]> {
	const result = await runGh(io, [
		"api",
		"--method",
		"GET",
		`users/${encodeURIComponent(user)}/keys`,
	]);
	if (result.code !== 0) {
		throw new CliError(`couldn't read ${user}'s SSH keys from GitHub`, {
			why: tail(result, 2),
			fix: `Check the name at https://github.com/${user}.keys`,
		});
	}
	const keys = (JSON.parse(result.stdout) as SshKey[]).filter((key) =>
		ageKeyTypes.some((type) => key.key.startsWith(`${type} `)),
	);
	if (keys.length === 0) {
		throw new CliError(`${user} has no SSH key on GitHub that age can encrypt to`, {
			why: "rly encrypts each secret to the user's ssh-ed25519 or ssh-rsa keys",
			fix: `Ask ${user} to add one at https://github.com/settings/keys, then grant again`,
		});
	}
	return keys;
}

/** Encrypts `plaintext` to every key, as armored age. The plaintext goes through stdin. */
export async function encrypt(io: Io, keys: SshKey[], plaintext: string): Promise<string> {
	const recipients = keys.flatMap((key) => ["--recipient", key.key]);
	const result = await age(io, ["--encrypt", "--armor", ...recipients], plaintext);
	if (result.code !== 0) {
		throw new CliError("age couldn't encrypt the secret", { why: tail(result, 2) });
	}
	return result.stdout;
}

/** Decrypts armored age with an SSH private key file. */
export async function decrypt(io: Io, identity: string, ciphertext: string): Promise<string> {
	const result = await age(io, ["--decrypt", "--identity", identity], ciphertext);
	if (result.code === 0) return result.stdout;
	const why = tail(result, 2);
	if (why.includes("no identity matched")) {
		throw new CliError(`${identity} can't open this secret`, {
			why: "It's encrypted to the SSH keys on your GitHub account as of the latest grant",
			fix: "Pass --identity with one of those keys, or ask the hub's owner to grant it again after you add this one",
		});
	}
	throw new CliError("age couldn't decrypt the secret", { why });
}

/** The SSH private key to decrypt with: the given file, else ~/.ssh/id_ed25519 or id_rsa. */
export async function findIdentity(io: Io, given?: string): Promise<string> {
	if (given !== undefined) return given;
	const ssh = join(homeFrom(io.env), ".ssh");
	for (const file of ["id_ed25519", "id_rsa"]) {
		const path = join(ssh, file);
		if (
			await stat(path).then(
				() => true,
				() => false,
			)
		)
			return path;
	}
	throw new CliError(`no SSH key in ${ssh}`, {
		fix: "Pass --identity with the private key of an SSH key on your GitHub account",
	});
}

async function age(io: Io, args: string[], input: string): Promise<ProcResult> {
	const result = await io.exec("age", args, { cwd: tmpdir(), env: io.env, input });
	if (result.code === 127) {
		throw new CliError("age isn't installed", {
			why: "rly secret uses it to encrypt to SSH keys",
			fix: "Install it: `brew install age` or `apt install age`, or see https://age-encryption.org",
		});
	}
	return result;
}
