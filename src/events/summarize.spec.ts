import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fixtures } from "../../test/fixtures/github.ts";
import { summarizers } from "./kinds/index.ts";
import { summarize } from "./summarize.ts";

describe("summarize", () => {
	it("should summarize a pull request with its number, head and state", () => {
		// Arrange
		const { kind, payload } = fixtures["pull_request.opened"];

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary).toEqual({
			kind: "pull_request",
			action: "opened",
			repo: "Codertocat/Hello-World",
			prs: [2],
			actor: "Codertocat",
			sha: "ec26c3e57ca3a959ca5aad62de7213c562f8c821",
			branch: "changes",
			base: "master",
			author: "Codertocat",
			name: "Update the README with new information.",
			status: "open",
			url: "https://github.com/Codertocat/Hello-World/pull/2",
		});
	});

	it("should mark a pull request from a fork, or from a fork since deleted", () => {
		// Arrange
		const { kind, payload } = fixtures["pull_request.opened"];
		const { head } = payload.pull_request;
		const fromFork = (repo: unknown) => ({
			...payload,
			pull_request: { ...payload.pull_request, head: { ...head, repo } },
		});

		// Act
		const forked = summarize(kind, fromFork({ ...head.repo, full_name: "someone/Hello-World" }));
		const deleted = summarize(kind, fromFork(null));

		// Assert
		expect([forked.fork, deleted.fork]).toEqual([true, true]);
	});

	it("should name the failed check run and its pull request", () => {
		// Arrange
		const { kind, payload } = fixtures["check_run.completed"];

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary).toMatchObject({
			prs: [2],
			name: "Octocoders-linter",
			status: "completed",
			conclusion: "failure",
			url: "https://github.com/Codertocat/Hello-World/runs/128620228",
		});
	});

	it("should take a workflow run's pull requests, run id and workflow file", () => {
		// Arrange
		const { kind, payload } = fixtures["workflow_run.completed"];
		const intoThisRepo = { ...payload, repository: { ...payload.repository, id: 186853002 } };

		// Act
		const summary = summarize(kind, intoThisRepo);

		// Assert
		expect(summary).toMatchObject({
			prs: [2],
			id: 289782451,
			conclusion: "success",
			branch: "master",
			workflow: ".github/workflows/test.yml",
		});
		expect(summary).not.toHaveProperty("name");
	});

	it("should leave out pull requests into another repo, like a fork's upstream", () => {
		// Arrange: this example run is in octo-org/octo-repo, its listed PR into Codertocat/Hello-World.
		const { kind, payload } = fixtures["workflow_run.completed"];

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary.prs).toEqual([]);
	});

	it("should give a review its reviewer's standing in the repo", () => {
		// Arrange
		const { kind, payload } = fixtures["pull_request_review.submitted"];

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary).toMatchObject({ status: "commented", association: "OWNER" });
	});

	it("should give a workflow job its workflow name and branch but no pull request", () => {
		// Arrange
		const { kind, payload } = fixtures["workflow_job.completed"];

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary).toMatchObject({
			prs: [],
			branch: "main",
			name: "CodeQL / linters",
			conclusion: "failure",
			runner: "GitHub Actions 5",
		});
	});

	it("should name a job alone when it has no workflow name, and leave out a missing branch", () => {
		// Arrange
		const { kind, payload } = fixtures["workflow_job.queued"];
		const job = { ...payload.workflow_job, workflow_name: null, head_branch: null };

		// Act
		const summary = summarize(kind, { ...payload, workflow_job: job });

		// Assert
		expect(summary).toMatchObject({ name: "update", status: "queued" });
		expect(summary).not.toHaveProperty("branch");
	});

	it("should leave the runner out of a job no runner picked up", () => {
		// Arrange
		const { kind, payload } = fixtures["workflow_job.completed"];
		const withRunner = (runner_name: string | null) => ({
			...payload,
			workflow_job: { ...payload.workflow_job, conclusion: "cancelled", runner_name },
		});

		// Act
		const empty = summarize(kind, withRunner(""));
		const missing = summarize(kind, withRunner(null));

		// Assert
		expect(empty).toMatchObject({ conclusion: "cancelled" });
		expect(empty).not.toHaveProperty("runner");
		expect(missing).not.toHaveProperty("runner");
	});

	it("should read the pull request from a merge queue ref", () => {
		// Arrange
		const { kind, payload } = fixtures["merge_group.checks_requested"];

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary).toMatchObject({
			prs: [104],
			branch: "main",
			sha: "2ffea6db159f6b6c47a24e778fb9ef40cf6b1c7d",
		});
	});

	it("should keep a merge group's destroy reason", () => {
		// Arrange
		const { kind, payload } = fixtures["merge_group.checks_requested"];

		// Act
		const summary = summarize(kind, { ...payload, action: "destroyed", reason: "dequeued" });

		// Assert
		expect(summary).toMatchObject({ action: "destroyed", status: "dequeued" });
	});

	it("should file a branch push by branch and a tag push by tag", () => {
		// Arrange
		const branch = fixtures["push.branch"];
		const tag = fixtures["push.tag-deleted"];

		// Act
		const branchSummary = summarize(branch.kind, branch.payload);
		const tagSummary = summarize(tag.kind, tag.payload);

		// Assert
		expect(branchSummary).toMatchObject({ branch: "master", status: "created" });
		expect(tagSummary).toMatchObject({ name: "simple-tag", status: "deleted" });
		expect(tagSummary).not.toHaveProperty("branch");
	});

	it("should treat a comment on a pull request as the pull request's", () => {
		// Arrange
		const { kind, payload } = fixtures["issue_comment.created"];
		const onPullRequest = { ...payload, issue: { ...payload.issue, pull_request: { url: "" } } };

		// Act
		const onIssue = summarize(kind, payload);
		const onPr = summarize(kind, onPullRequest);

		// Assert
		expect(onIssue).toMatchObject({ issue: 1, prs: [] });
		expect(onPr).toMatchObject({ prs: [1] });
		expect(onPr).not.toHaveProperty("issue");
	});

	it("should carry the hook id on a ping", () => {
		// Arrange
		const { kind, payload } = fixtures.ping;

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary).toMatchObject({ kind: "ping", id: 109948940, repo: "Octocoders/Hello-World" });
	});

	it("should give kinds without a summarizer the shared fields", () => {
		// Arrange
		const { kind, payload } = fixtures["star.created"];

		// Act
		const summary = summarize(kind, payload);

		// Assert
		expect(summary).toEqual({
			kind: "star",
			action: "created",
			repo: "Codertocat/Hello-World",
			prs: [],
			actor: "Codertocat",
		});
	});

	it("should name the org for an event with no repo", () => {
		// Arrange
		const payload = { action: "member_added", organization: { login: "cutenode" } };

		// Act
		const summary = summarize("organization", payload);

		// Assert
		expect(summary).toEqual({
			kind: "organization",
			action: "member_added",
			org: "cutenode",
			prs: [],
		});
	});

	it("should have a real fixture for every kind it summarizes", () => {
		// Arrange
		const covered = new Set(Object.values(fixtures).map((fixture) => fixture.kind));

		// Act
		const missing = [...summarizers.keys()].filter((kind) => !covered.has(kind));

		// Assert
		expect(missing).toEqual([]);
	});

	// Every fixture, not a random sample, which could skip a kind and leave it untested.
	it.each(Object.entries(fixtures))(
		"should never emit undefined fields for %s, and always a prs array",
		(_name, { kind, payload }) => {
			// Act
			const summary = summarize(kind, payload);

			// Assert
			expect(Object.values(summary)).not.toContain(undefined);
			expect(Array.isArray(summary.prs)).toBe(true);
		},
	);

	it("should always keep repo, actor and action for any unknown kind", async () => {
		await fc.assert(
			fc.property(
				fc.string(),
				fc.string({ minLength: 1 }),
				fc.string({ minLength: 1 }),
				(action, repo, actor) => {
					// Arrange
					const payload = { action, repository: { full_name: repo }, sender: { login: actor } };

					// Act
					const summary = summarize(`unknown-${action}`, payload);

					// Assert
					expect(summary).toMatchObject({ action, repo, actor, prs: [] });
				},
			),
		);
	});
});
