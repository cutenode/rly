import { defineKind } from "../summary.ts";

export default defineKind("issues", ({ issue }) => ({
	issue: issue.number,
	name: issue.title,
	status: issue.state ?? undefined,
	url: issue.html_url,
}));
