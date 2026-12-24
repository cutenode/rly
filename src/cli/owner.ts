import type { Context } from "./command.ts";
import { readConfig } from "./config.ts";
import { CliError } from "./errors.ts";
import type { Admin } from "./hub-api.ts";

/**
 * The owner's hub and admin token, which only `rly setup` writes. Always the hub setup
 * deployed, never the top-level one, which `setup --connect` can point at someone else's.
 */
export async function ownerAdmin(context: Context): Promise<Admin> {
	const config = await readConfig(context.dirs);
	if (!config.owner?.hub) {
		throw new CliError("this machine doesn't own a hub", {
			why: "Only the machine that ran `rly setup` can manage tokens and secrets",
			fix: "Run this there, or deploy your own hub with `rly setup --repos owner/name --yes`",
		});
	}
	return { hub: config.owner.hub, adminToken: config.owner.adminToken };
}
