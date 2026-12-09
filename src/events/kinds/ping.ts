import { defineKind } from "../summary.ts";

export default defineKind("ping", (ping) => ({
	id: ping.hook_id,
	name: ping.zen,
}));
