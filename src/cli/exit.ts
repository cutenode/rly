/**
 * Exits once `stream` has written everything queued on it. On macOS a pipe to stdout is
 * asynchronous, so a bare process.exit drops whatever a slow reader like jq hasn't taken
 * yet: `rly prs --json | jq` lost all but the first 64 KB.
 */
export function exitWhenFlushed(
	code: number,
	stream: NodeJS.WritableStream = process.stdout,
): void {
	stream.write("", () => process.exit(code));
}
