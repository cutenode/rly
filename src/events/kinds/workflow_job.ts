import { defineKind } from "../summary.ts";

// Jobs carry no pull request numbers. The hub adds them from the branch when it knows the PR.
export default defineKind("workflow_job", ({ workflow_job: job }) => ({
	sha: job.head_sha,
	branch: job.head_branch ?? undefined,
	name: job.workflow_name ? `${job.workflow_name} / ${job.name}` : job.name,
	id: job.id,
	status: job.status,
	conclusion: job.conclusion ?? undefined,
	// GitHub sends an empty name for a job no runner ever picked up.
	runner: job.runner_name || undefined,
	url: job.html_url,
}));
