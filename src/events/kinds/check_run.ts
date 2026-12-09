import { defineKind, ownPullRequests } from "../summary.ts";

export default defineKind("check_run", ({ check_run: run, repository }) => ({
	prs: ownPullRequests(run.pull_requests, repository.id),
	sha: run.head_sha,
	branch: run.check_suite.head_branch ?? undefined,
	name: run.name,
	id: run.id,
	status: run.status,
	conclusion: run.conclusion ?? undefined,
	url: run.html_url ?? undefined,
}));
