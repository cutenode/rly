import { branchFromRef, defineKind } from "../summary.ts";

export default defineKind("push", (push) => ({
	sha: push.after,
	branch: branchFromRef(push.ref),
	name: push.ref.startsWith("refs/tags/") ? push.ref.slice("refs/tags/".length) : undefined,
	status: push.deleted ? "deleted" : push.forced ? "forced" : push.created ? "created" : undefined,
	url: push.compare,
	actor: push.sender?.login ?? push.pusher.name,
}));
