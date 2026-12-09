import { defineKind } from "../summary.ts";

export default defineKind("workflow_run", ({ workflow_run: run }) => ({
	prs: run.pull_requests.flatMap((pr) => (pr ? [pr.number] : [])),
	sha: run.head_sha,
	branch: run.head_branch ?? undefined,
	name: run.name || undefined,
	id: run.id,
	status: run.status ?? undefined,
	conclusion: run.conclusion ?? undefined,
	url: run.html_url,
}));
