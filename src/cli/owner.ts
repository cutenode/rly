import type { Context } from "./command.ts";
import { readConfig } from "./config.ts";
import { CliError } from "./errors.ts";
import type { Admin } from "./hub-api.ts";

/** The hub and admin token from the owner's config.json, which only `rly setup` writes. */
export async function ownerAdmin(context: Context): Promise<Admin> {
	const config = await readConfig(context.dirs);
	if (!config.owner || !config.hub) {
		throw new CliError("this machine doesn't own a hub", {
			why: "Managing tokens needs the admin token `rly setup` saved on the owner's machine",
			fix: "Run it on the machine that ran `rly setup`, or run `rly setup --repos owner/name --yes` to deploy your own",
		});
	}
	return { hub: config.hub, adminToken: config.owner.adminToken };
}
