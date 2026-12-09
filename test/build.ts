// Builds the package before the CLI tests, so they run the hub bundle `rly setup` deploys
// and the package-contents test sees what npm would publish.
import { execFileSync } from "node:child_process";

export default function build(): void {
	execFileSync("pnpm", ["run", "--silent", "build"], { stdio: ["ignore", "ignore", "inherit"] });
}
