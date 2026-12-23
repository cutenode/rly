import { defineKind, ownPullRequests } from "../summary.ts";

export default defineKind("workflow_run", ({ workflow_run: run, repository }) => ({
	prs: ownPullRequests(run.pull_requests, repository.id),
	sha: run.head_sha,
	branch: run.head_branch ?? undefined,
	name: run.name || undefined,
	workflow: run.path,
	id: run.id,
	status: run.status ?? undefined,
	conclusion: run.conclusion ?? undefined,
	url: run.html_url,
}));
