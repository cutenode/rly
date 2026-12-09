import { readFileSync } from "node:fs";

/** This package's version. package.json sits two folders up from both src/cli and dist/cli. */
export const version: string = (
	JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
		version: string;
	}
).version;
