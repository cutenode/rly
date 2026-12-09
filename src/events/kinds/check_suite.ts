import { defineKind } from "../summary.ts";

export default defineKind("check_suite", ({ check_suite: suite }) => ({
	prs: suite.pull_requests.map((pr) => pr.number),
	sha: suite.head_sha,
	branch: suite.head_branch ?? undefined,
	name: suite.app.name,
	id: suite.id,
	status: suite.status ?? undefined,
	conclusion: suite.conclusion ?? undefined,
}));
