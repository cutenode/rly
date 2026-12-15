import { chmod, mkdir, open, rename, writeFile } from "node:fs/promises";

// rly's files hold the hub's secrets and summaries of private repos' events, so only their
// owner can read them. The modes mkdir and open take only apply to what they create, so
// folders and files from before rly made them private get a chmod too.

export const privateDirMode = 0o700;
export const privateFileMode = 0o600;

/** Makes `dir` and any missing parents only you can open, and tightens `dir` if it exists. */
export async function makePrivateDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: privateDirMode });
	await chmod(dir, privateDirMode);
}

/** Appends to `file`, making it only you can read, whether it's new or not. */
export async function appendPrivate(file: string, text: string): Promise<void> {
	const handle = await open(file, "a", privateFileMode);
	try {
		await handle.chmod(privateFileMode);
		await handle.appendFile(text);
	} finally {
		await handle.close();
	}
}

/**
 * Replaces `file` with one only you can read. It goes to a temp file first, so readers
 * and crashes never see half of it.
 */
export async function writePrivate(file: string, text: string): Promise<void> {
	const temp = `${file}.tmp`;
	await writeFile(temp, text, { mode: privateFileMode });
	// One left by an earlier crash keeps its own mode.
	await chmod(temp, privateFileMode);
	await rename(temp, file);
}
