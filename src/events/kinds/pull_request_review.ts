import { defineKind } from "../summary.ts";

export default defineKind("pull_request_review", ({ pull_request: pr, review }) => ({
	prs: [pr.number],
	sha: review.commit_id,
	branch: pr.head.ref,
	id: review.id,
	status: review.state,
	url: review.html_url,
}));
