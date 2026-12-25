import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { inScope, matchesFilter, repoMatches, type EventFilter } from "./filter.ts";
import type { EventSummary } from "./summary.ts";

const name = fc.stringMatching(/^[\w.-]+$/);

describe("repoMatches", () => {
	it("should match an exact repo, an owner wildcard and everything", () => {
		expect(repoMatches("cutenode/nodevu", "cutenode/nodevu")).toBe(true);
		expect(repoMatches("cutenode/*", "cutenode/nodevu")).toBe(true);
		expect(repoMatches("*", "anyone/anything")).toBe(true);
	});

	it("should not match another repo or another owner", () => {
		expect(repoMatches("cutenode/docov", "cutenode/nodevu")).toBe(false);
		expect(repoMatches("cutenode/*", "cutenodes/nodevu")).toBe(false);
	});

	it("should ignore case like GitHub does", async () => {
		await fc.assert(
			fc.property(name, name, (owner, repo) => {
				expect(
					repoMatches(`${owner}/${repo}`.toUpperCase(), `${owner}/${repo}`.toLowerCase()),
				).toBe(true);
			}),
		);
	});

	it("should never let an owner wildcard match a different owner", async () => {
		await fc.assert(
			fc.property(name, name, name, (owner, other, repo) => {
				fc.pre(owner.toLowerCase() !== other.toLowerCase());
				expect(repoMatches(`${owner}/*`, `${other}/${repo}`)).toBe(false);
			}),
		);
	});
});

describe("inScope", () => {
	it("should let owner wildcards see their org's events", () => {
		expect(inScope(["cutenode/*"], { org: "cutenode" })).toBe(true);
		expect(inScope(["cutenode/nodevu"], { org: "cutenode" })).toBe(false);
	});

	it("should show events with neither repo nor org only to everything tokens", () => {
		expect(inScope(["cutenode/*"], {})).toBe(false);
		expect(inScope(["*"], {})).toBe(true);
	});
});

describe("matchesFilter", () => {
	it("should match everything with an empty filter", () => {
		expect(matchesFilter(filter({}), event({}))).toBe(true);
	});

	it("should need every given list to match", () => {
		// Arrange
		const failedRun = event({ kind: "workflow_run", action: "completed", prs: [874] });

		// Act
		const both = matchesFilter(filter({ prs: [874], kinds: ["workflow_run"] }), failedRun);
		const wrongAction = matchesFilter(filter({ prs: [874], actions: ["requested"] }), failedRun);

		// Assert
		expect(both).toBe(true);
		expect(wrongAction).toBe(false);
	});

	it("should treat values in one list as alternatives", () => {
		expect(matchesFilter(filter({ prs: [1, 874] }), event({ prs: [874] }))).toBe(true);
	});

	it("should not match an action filter on an event without one", () => {
		expect(matchesFilter(filter({ actions: ["opened"] }), event({ kind: "push" }))).toBe(false);
	});

	it("should keep only events with a listed conclusion", () => {
		// Arrange
		const byConclusion = filter({ conclusions: ["cancelled", "failure"] });

		// Act
		const kept = [
			event({ kind: "workflow_job", conclusion: "cancelled" }),
			event({ kind: "workflow_run", conclusion: "failure" }),
			event({ kind: "workflow_job", conclusion: "success" }),
			event({ kind: "workflow_job", status: "queued" }),
		].map((each) => matchesFilter(byConclusion, each));

		// Assert
		expect(kept).toEqual([true, true, false, false]);
	});

	it("should filter by repo pattern", () => {
		expect(matchesFilter(filter({ repos: ["cutenode/*"] }), event({ repo: "bnb/swipe" }))).toBe(
			false,
		);
	});
});

// Helpers

function filter(parts: Partial<EventFilter>): EventFilter {
	return { repos: [], prs: [], kinds: [], actions: [], conclusions: [], ...parts };
}

function event(parts: Partial<EventSummary>): EventSummary {
	return { seq: 1, at: "2026-12-09T15:00:00.000Z", delivery: "d", kind: "ping", prs: [], ...parts };
}
