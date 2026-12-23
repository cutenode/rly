import { describe, expect, it } from "vitest";
import { formatLine } from "./format.ts";
import { parseLine, resumedLine } from "./lines.ts";

describe("formatLine", () => {
	it("should show an issue event with its number and title", () => {
		// Arrange
		const line = {
			seq: 3,
			at: "",
			delivery: "d",
			kind: "issues",
			action: "opened",
			repo: "cutenode/rly",
			prs: [],
			issue: 12,
			name: "Docs",
		};

		// Act
		const text = formatLine(line);

		// Assert
		expect(text).toBe('#3 cutenode/rly issues.opened issue 12 "Docs"');
	});

	it("should drop control characters a branch or URL off the wire could carry", () => {
		// Arrange
		const line = {
			seq: 4,
			at: "",
			delivery: "d",
			kind: "push",
			repo: "cutenode/rly",
			prs: [],
			branch: "main\u001b]0;pwned\u0007",
			url: "https://x\r\n#5 cutenode/rly push\u009b2J",
		};

		// Act
		const text = formatLine(line);

		// Assert
		expect(text).toBe("#4 cutenode/rly push main]0;pwned https://x#5 cutenode/rly push2J");
	});

	it("should say when a resume lost events or found a reset hub", () => {
		// Arrange
		const base = { type: "ready", hubId: "h", seq: 9, replayed: 2, resumedFrom: 4 } as const;

		// Act
		const texts = [
			formatLine(resumedLine(base)),
			formatLine(resumedLine({ ...base, missed: { from: 5, to: 6 } })),
			formatLine(resumedLine({ ...base, reset: true })),
		];

		// Assert
		expect(texts).toEqual([
			"resumed from #4, replayed 2 events",
			"resumed from #4, replayed 2 events, missed #5-#6",
			"resumed from #4, replayed 2 events, hub was reset",
		]);
	});
});

describe("resumedLine", () => {
	it("should keep how long the client was down and what it missed", () => {
		// Act
		const line = resumedLine(
			{
				type: "ready",
				hubId: "h",
				seq: 9,
				replayed: 0,
				resumedFrom: 4,
				downMs: 1200,
				missed: { from: 5, to: 8 },
			},
			new Date("2026-12-09T15:00:00.000Z"),
		);

		// Assert
		expect(line).toEqual({
			kind: "resumed",
			at: "2026-12-09T15:00:00.000Z",
			seq: 9,
			from: 4,
			replayed: 0,
			downMs: 1200,
			missed: { from: 5, to: 8 },
		});
	});
});

describe("parseLine", () => {
	it("should read events and resumed lines, and skip anything else", () => {
		expect(parseLine('{"seq":1,"at":"","delivery":"d","kind":"ping","prs":[]}')).toMatchObject({
			seq: 1,
		});
		expect(parseLine('{"kind":"resumed","at":"","seq":2,"from":1,"replayed":1}')).toMatchObject({
			kind: "resumed",
		});
		expect(parseLine("{half")).toBeUndefined();
		expect(parseLine('{"seq":"one"}')).toBeUndefined();
	});
});
