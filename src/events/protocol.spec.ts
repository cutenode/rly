import { describe, expect, it } from "vitest";
import { parseFrame } from "./protocol.ts";

describe("parseFrame", () => {
	it("should read hello and event frames", () => {
		expect(parseFrame('{"type":"hello","hub":"h1","seq":3,"oldest":1,"replay":2}')).toEqual({
			type: "hello",
			hub: "h1",
			seq: 3,
			oldest: 1,
			replay: 2,
		});
		expect(
			parseFrame(
				'{"type":"event","event":{"seq":1,"at":"","delivery":"d","kind":"ping","prs":[]}}',
			),
		).toMatchObject({ type: "event" });
	});

	it("should skip text that isn't a frame", () => {
		expect(parseFrame("pong")).toBeUndefined();
		expect(parseFrame('{"type":"gossip"}')).toBeUndefined();
	});
});
