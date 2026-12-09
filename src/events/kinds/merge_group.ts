import { branchFromRef, defineKind } from "../summary.ts";

// The queue's ref names the pull request: refs/heads/gh-readonly-queue/main/pr-874-<sha>.
const queuedPr = /\/pr-(\d+)-[\da-f]+$/;

export default defineKind("merge_group", (payload) => {
	const group = payload.merge_group;
	const pr = queuedPr.exec(group.head_ref)?.[1];
	return {
		prs: pr === undefined ? [] : [Number(pr)],
		sha: group.head_sha,
		branch: branchFromRef(group.base_ref),
		status: "reason" in payload ? payload.reason : undefined,
	};
});
