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
			why: "Managing tokens needs the admin token `rly setup` saved on the owner's machine",
			fix: "Run it on the machine that ran `rly setup`, or run `rly setup --repos owner/name --yes` to deploy your own",
		});
	}
	return { hub: config.owner.hub, adminToken: config.owner.adminToken };
}
