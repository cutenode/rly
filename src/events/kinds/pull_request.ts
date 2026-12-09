import { defineKind } from "../summary.ts";

export default defineKind("pull_request", ({ pull_request: pr }) => ({
	prs: [pr.number],
	sha: pr.head.sha,
	branch: pr.head.ref,
	name: pr.title,
	status: pr.merged ? "merged" : pr.state,
	url: pr.html_url,
}));
