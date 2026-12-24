import { defineKind } from "../summary.ts";

export default defineKind("pull_request", ({ pull_request: pr }) => ({
	prs: [pr.number],
	sha: pr.head.sha,
	branch: pr.head.ref,
	base: pr.base.ref,
	author: pr.user?.login,
	// A fork's branch shares only its name with a local one. A deleted fork has no repo.
	fork: pr.head.repo?.full_name !== pr.base.repo.full_name || undefined,
	name: pr.title,
	status: pr.merged ? "merged" : pr.state,
	url: pr.html_url,
}));
