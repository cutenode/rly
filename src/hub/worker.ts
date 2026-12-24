import { verify } from "@octokit/webhooks-methods";
import { createError, parseError, type RequestLogger } from "evlog";
import { initWorkersLogger, withEvlog } from "evlog/workers";
import * as v from "valibot";
import pkg from "../../package.json" with { type: "json" };
import {
	paths,
	repoPatternPattern,
	secretFingerprint,
	secretNamePattern,
	secretNames,
	tokenNamePattern,
	type Health,
} from "../events/protocol.ts";
import type { RlyHub } from "./hub.ts";
import { bearer, sameSecret } from "./tokens.ts";

export { RlyHub } from "./hub.ts";

initWorkersLogger({ env: { service: "rly-hub" } });

type Hub = DurableObjectStub<RlyHub>;

const payloadPath = new RegExp(`^${paths.events}/(\\d+)$`);
const tokenPath = new RegExp(`^${paths.tokens}/([^/]+)$`);
const grantPath = new RegExp(`^${paths.grants}/([^/]+)/([^/]+)$`);
const secretPath = new RegExp(`^${paths.secrets}(?:/([^/]+))?$`);

// setup keeps the secrets the same on the Worker, each webhook and config.json. Setting one
// by hand leaves the others behind.
const ownerFix = "Ask the hub's owner to run `rly setup --yes`";
const listTokensFix = "Run `rly tokens ls` to see the names";
// Armored age for a few SSH keys and a token is about 1 KB. This leaves room for a key file.
const maxCiphertext = 64 * 1024;

export default withEvlog<Env>(async (request, env, _ctx, log) => {
	const url = new URL(request.url);
	const hub = env.HUB.getByName("hub");
	try {
		if (url.pathname === paths.health) return await health(request, env);
		if (url.pathname === paths.webhook) return await receiveWebhook(request, env, hub, log);
		if (url.pathname === paths.events) return await hub.fetch(request);
		const seq = payloadPath.exec(url.pathname)?.[1];
		if (seq !== undefined && request.method === "GET") {
			return await hub.payload(bearer(request), Number(seq));
		}
		if (url.pathname === paths.tokens || tokenPath.test(url.pathname)) {
			return await manageTokens(request, url, env, hub, log);
		}
		if (url.pathname === paths.grants || grantPath.test(url.pathname)) {
			return await manageGrants(request, url, env, hub, log);
		}
		const secret = secretPath.exec(url.pathname);
		if (secret && request.method === "GET") {
			const name = secret[1] === undefined ? undefined : decodeURIComponent(secret[1]);
			return await hub.ownSecrets(bearer(request), name);
		}
		throw createError({ message: "not found", status: 404 });
	} catch (error) {
		return errorResponse(error, log);
	}
});

async function health(request: Request, env: Env): Promise<Response> {
	if (request.method !== "GET") throw createError({ message: "use GET", status: 405 });
	const fingerprints = await Promise.all(
		secretNames.map(async (name) => [name, env[name] ? await secretFingerprint(env[name]) : null]),
	);
	const body: Health = {
		service: "rly",
		version: pkg.version,
		secrets: Object.fromEntries(fingerprints) as Health["secrets"],
	};
	return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}

async function receiveWebhook(
	request: Request,
	env: Env,
	hub: Hub,
	log: RequestLogger,
): Promise<Response> {
	if (request.method !== "POST") throw createError({ message: "use POST", status: 405 });
	if (!env.WEBHOOK_SECRET) {
		throw createError({
			message: "the hub has no webhook secret",
			status: 503,
			why: "WEBHOOK_SECRET isn't set on this Worker",
			fix: ownerFix,
		});
	}
	const kind = request.headers.get("X-GitHub-Event");
	const delivery = request.headers.get("X-GitHub-Delivery");
	const signature = request.headers.get("X-Hub-Signature-256");
	log.set({ webhook: { kind, delivery } });
	if (!kind || !delivery) {
		throw createError({
			message: "not a GitHub delivery",
			status: 400,
			why: "X-GitHub-Event or X-GitHub-Delivery is missing",
		});
	}
	if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
		throw createError({
			message: "deliveries must be JSON",
			status: 415,
			fix: "Set the webhook's content type to application/json",
		});
	}
	const body = await request.text();
	if (!signature || !(await signatureMatches(env.WEBHOOK_SECRET, body, signature))) {
		throw createError({
			message: "signature mismatch",
			status: 401,
			why: "X-Hub-Signature-256 is missing or wasn't made with this hub's secret",
			fix: ownerFix,
		});
	}
	const result = await hub.ingest(kind, delivery, body);
	if (!result.ok) throw createError({ message: "the payload isn't valid JSON", status: 400 });
	log.set({
		webhook: { seq: result.seq, duplicate: result.duplicate, delivered: result.delivered },
	});
	if (!result.payloadKept) log.warn("payload too big to keep, stored its summary only");
	return Response.json({ seq: result.seq, duplicate: result.duplicate }, { status: 202 });
}

/** octokit's verify uses crypto.subtle.verify, which compares in constant time. It throws on non-hex input. */
async function signatureMatches(secret: string, body: string, signature: string): Promise<boolean> {
	if (!/^sha256=[\da-f]{64}$/i.test(signature)) return false;
	return verify(secret, body, signature);
}

const tokenBody = v.object({
	repos: v.pipe(v.array(v.pipe(v.string(), v.regex(repoPatternPattern))), v.minLength(1)),
});

/** Throws unless the request carries the hub's ADMIN_TOKEN. */
async function requireAdmin(request: Request, env: Env): Promise<void> {
	if (!env.ADMIN_TOKEN) {
		throw createError({
			message: "the hub has no admin token",
			status: 503,
			why: "ADMIN_TOKEN isn't set on this Worker",
			fix: ownerFix,
		});
	}
	const given = bearer(request);
	if (given === undefined || !(await sameSecret(given, env.ADMIN_TOKEN))) {
		throw createError({ message: "wrong or missing admin token", status: 401 });
	}
}

async function manageTokens(
	request: Request,
	url: URL,
	env: Env,
	hub: Hub,
	log: RequestLogger,
): Promise<Response> {
	await requireAdmin(request, env);
	if (url.pathname === paths.tokens) {
		if (request.method !== "GET") throw createError({ message: "use GET", status: 405 });
		return Response.json(await hub.tokens());
	}
	const name = decodeURIComponent(tokenPath.exec(url.pathname)?.[1] ?? "");
	if (!tokenNamePattern.test(name)) {
		throw createError({
			message: `"${name}" can't be a token name`,
			status: 400,
			fix: "Use letters, digits, '.', '_' and '-', up to 64 characters",
		});
	}
	log.set({ admin: { token: name, method: request.method } });
	if (request.method === "DELETE") {
		if (!(await hub.removeToken(name)))
			throw createError({ message: `no token "${name}"`, status: 404, fix: listTokensFix });
		return new Response(null, { status: 204 });
	}
	if (request.method !== "PUT" && request.method !== "PATCH") {
		throw createError({ message: "use PUT, PATCH or DELETE", status: 405 });
	}
	const parsed = v.safeParse(tokenBody, await request.json().catch(() => undefined));
	if (!parsed.success) {
		throw createError({
			message: "bad token body",
			status: 400,
			fix: 'Send {"repos": ["owner/name"]}. Each entry is owner/name, owner/* or *',
		});
	}
	const scope = { name, repos: parsed.output.repos };
	// PUT issues a new value. PATCH only changes the repos, so the token's sockets stay open.
	if (request.method === "PUT") return Response.json(await hub.putToken(scope));
	if (!(await hub.setTokenRepos(scope))) {
		throw createError({ message: `no token "${name}"`, status: 404, fix: listTokensFix });
	}
	return Response.json(scope);
}

const grantBody = v.object({
	ciphertext: v.pipe(
		v.string(),
		v.startsWith("-----BEGIN AGE ENCRYPTED FILE-----"),
		v.maxLength(maxCiphertext),
	),
	keys: v.pipe(v.array(v.pipe(v.number(), v.safeInteger())), v.minLength(1)),
});

async function manageGrants(
	request: Request,
	url: URL,
	env: Env,
	hub: Hub,
	log: RequestLogger,
): Promise<Response> {
	await requireAdmin(request, env);
	if (url.pathname === paths.grants) {
		if (request.method !== "GET") throw createError({ message: "use GET", status: 405 });
		return Response.json(await hub.secrets());
	}
	const [user, name] = (grantPath.exec(url.pathname) as RegExpExecArray)
		.slice(1)
		.map((part) => decodeURIComponent(part)) as [string, string];
	if (!tokenNamePattern.test(user) || !secretNamePattern.test(name)) {
		throw createError({
			message: `"${user}/${name}" isn't a user and a secret name`,
			status: 400,
			fix: "Use letters, digits, '.', '_' and '-', up to 64 characters, for each",
		});
	}
	log.set({ admin: { grant: `${user}/${name}`, method: request.method } });
	if (request.method === "DELETE") {
		if (!(await hub.revokeSecret(user, name))) {
			throw createError({
				message: `no secret "${name}" for ${user}`,
				status: 404,
				fix: "Run `rly secret list` to see the grants",
			});
		}
		return new Response(null, { status: 204 });
	}
	if (request.method !== "PUT") throw createError({ message: "use PUT or DELETE", status: 405 });
	const parsed = v.safeParse(grantBody, await request.json().catch(() => undefined));
	if (!parsed.success) {
		throw createError({
			message: "bad secret body",
			status: 400,
			fix: `Send {"ciphertext": "<armored age file, up to ${maxCiphertext} bytes>", "keys": [<GitHub key ids>]}`,
		});
	}
	const granted = await hub.grantSecret(user, name, parsed.output);
	if (!granted) {
		throw createError({
			message: `no token "${user}"`,
			status: 404,
			why: "A user fetches their secrets with the client token named for them",
			fix: `Run \`rly tokens add ${user} --repos <repos>\` first`,
		});
	}
	return Response.json(granted);
}

function errorResponse(error: unknown, log: RequestLogger): Response {
	const parsed = parseError(error);
	if (parsed.status >= 500) log.error(error instanceof Error ? error : String(error));
	return Response.json(
		{ error: parsed.message, why: parsed.why, fix: parsed.fix },
		{ status: parsed.status },
	);
}
