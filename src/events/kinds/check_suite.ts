import { defineKind, ownPullRequests } from "../summary.ts";

export default defineKind("check_suite", ({ check_suite: suite, repository }) => ({
	prs: ownPullRequests(suite.pull_requests, repository.id),
	sha: suite.head_sha,
	branch: suite.head_branch ?? undefined,
	name: suite.app.name,
	id: suite.id,
	status: suite.status ?? undefined,
	conclusion: suite.conclusion ?? undefined,
}));
