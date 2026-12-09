// Real GitHub payloads from @octokit/webhooks-examples 7.6.1 (MIT, github.com/octokit/webhooks),
// copied here because that package is deprecated. Names are <X-GitHub-Event>.<variant>.json.
import checkRunCompleted from "./github/check_run.completed.json" with { type: "json" };
import checkSuiteCompleted from "./github/check_suite.completed.json" with { type: "json" };
import issueCommentCreated from "./github/issue_comment.created.json" with { type: "json" };
import issuesOpened from "./github/issues.opened.json" with { type: "json" };
import mergeGroupChecksRequested from "./github/merge_group.checks_requested.json" with { type: "json" };
import ping from "./github/ping.json" with { type: "json" };
import pullRequestReviewSubmitted from "./github/pull_request_review.submitted.json" with { type: "json" };
import pullRequestClosed from "./github/pull_request.closed.json" with { type: "json" };
import pullRequestOpened from "./github/pull_request.opened.json" with { type: "json" };
import pullRequestSynchronize from "./github/pull_request.synchronize.json" with { type: "json" };
import pushBranch from "./github/push.branch.json" with { type: "json" };
import pushTagDeleted from "./github/push.tag-deleted.json" with { type: "json" };
import starCreated from "./github/star.created.json" with { type: "json" };
import workflowJobCompleted from "./github/workflow_job.completed.json" with { type: "json" };
import workflowJobQueued from "./github/workflow_job.queued.json" with { type: "json" };
import workflowRunCompleted from "./github/workflow_run.completed.json" with { type: "json" };
import workflowRunRequested from "./github/workflow_run.requested.json" with { type: "json" };

export interface Fixture {
	/** The X-GitHub-Event header GitHub sends with this payload. */
	kind: string;
	payload: Record<string, unknown>;
}

export const fixtures = {
	"check_run.completed": { kind: "check_run", payload: checkRunCompleted },
	"check_suite.completed": { kind: "check_suite", payload: checkSuiteCompleted },
	"issue_comment.created": { kind: "issue_comment", payload: issueCommentCreated },
	"issues.opened": { kind: "issues", payload: issuesOpened },
	"merge_group.checks_requested": { kind: "merge_group", payload: mergeGroupChecksRequested },
	"ping": { kind: "ping", payload: ping },
	"pull_request_review.submitted": { kind: "pull_request_review", payload: pullRequestReviewSubmitted },
	"pull_request.closed": { kind: "pull_request", payload: pullRequestClosed },
	"pull_request.opened": { kind: "pull_request", payload: pullRequestOpened },
	"pull_request.synchronize": { kind: "pull_request", payload: pullRequestSynchronize },
	"push.branch": { kind: "push", payload: pushBranch },
	"push.tag-deleted": { kind: "push", payload: pushTagDeleted },
	"star.created": { kind: "star", payload: starCreated },
	"workflow_job.completed": { kind: "workflow_job", payload: workflowJobCompleted },
	"workflow_job.queued": { kind: "workflow_job", payload: workflowJobQueued },
	"workflow_run.completed": { kind: "workflow_run", payload: workflowRunCompleted },
	"workflow_run.requested": { kind: "workflow_run", payload: workflowRunRequested },
} satisfies Record<string, Fixture>;

export type FixtureName = keyof typeof fixtures;
