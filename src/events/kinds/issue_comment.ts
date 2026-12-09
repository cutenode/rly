import { defineKind } from "../summary.ts";

// GitHub sends comments on pull requests as issue comments, marked by issue.pull_request.
export default defineKind("issue_comment", ({ issue, comment }) => ({
	...(issue.pull_request ? { prs: [issue.number] } : { issue: issue.number }),
	name: issue.title,
	id: comment.id,
	url: comment.html_url,
}));
