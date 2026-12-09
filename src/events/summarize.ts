import { summarizers } from "./kinds/index.ts";
import type { SummaryFields } from "./summary.ts";

/** Fields nearly every payload carries, read the same way for kinds without a summarizer. */
interface CommonPayload {
	action?: string;
	repository?: { full_name: string };
	organization?: { login: string };
	sender?: { login: string };
}

/** Summarizes any GitHub delivery. Kinds without a summarizer get the shared fields only. */
export function summarize(kind: string, payload: unknown): SummaryFields {
	const common = payload as CommonPayload;
	const repo = common.repository?.full_name;
	const base: SummaryFields = {
		kind,
		...(common.action === undefined ? {} : { action: common.action }),
		...(repo === undefined ? {} : { repo }),
		...(repo === undefined && common.organization ? { org: common.organization.login } : {}),
		prs: [],
		...(common.sender ? { actor: common.sender.login } : {}),
	};
	const specific = summarizers.get(kind)?.summarize(payload) ?? {};
	return dropUndefined({ ...base, ...specific });
}

function dropUndefined<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
