# rly

GitHub webhooks for local agents. You deploy a small hub to your own Cloudflare account, point your repos' webhooks at it, and every agent on your machine reads events from one local connection instead of polling GitHub.

## Set up your own hub

You need a Cloudflare account (the free plan is enough) and `gh` signed in as an admin of the repos.

```sh
npx @cutenode/rly setup --repos cutenode/nodevu,cutenode/* --yes
```

That deploys the hub to your account as a Worker named `rly` (`--name` to change it), sets its `WEBHOOK_SECRET` and `ADMIN_TOKEN`, adds a webhook to each repo (`owner/name`) or org (`owner/*`), pings each one and waits for the ping to come back through the hub. Then it gives this machine a token and saves everything to `~/.config/rly/config.json`, readable only by you. The secrets never leave that file and the Worker.

Run it again whenever you like. It reuses the secrets and token (a new token only when the hub refuses the saved one), adds new repos to the ones it already has, and puts back any hook setting that drifted, the secret included. `--repos` is only needed the first time. A repo whose hook can't be made isn't kept, and setup refuses a new `--name` or `--account-id`, which would leave the old hub running.

| Flag | What it does |
| --- | --- |
| `--repos` | repos and orgs for webhooks, comma-separated or repeated |
| `--yes` | asks nothing. Without it, setup asks before deploying when someone is at the terminal |
| `--name` | the Worker's name, so its URL is `https://<name>.<subdomain>.workers.dev` |
| `--account-id` | the Cloudflare account, when wrangler sees more than one |
| `--timeout` | how long to wait for the hub, its secrets and the pings. Default 60s |
| `--json` | prints the result as one JSON object |

**Cloudflare sign-in:** `npx --yes wrangler@4.171.0 login` once in a browser, or `CLOUDFLARE_API_TOKEN` in the environment. setup runs wrangler in an empty temp folder, so a wrangler config or `.env` in the folder you run it from changes nothing. A token needs **Account > Workers Scripts > Edit**, plus **Account > Account Settings > Read** so wrangler can find the account when you leave out `--account-id`. Durable Objects and secrets come with Workers Scripts. When neither is set up, setup prints a link to Cloudflare's token form with those filled in.

**GitHub:** setup runs `gh api`, so `gh` must be signed in as an admin of each repo. Org hooks also need the `admin:org_hook` scope: `gh auth refresh -h github.com -s admin:org_hook`. Hooks get JSON deliveries for every event rly summarizes, plus `workflow_run`.

### Tokens

Each person or machine reading your hub gets its own token, scoped to repos and revocable on its own. These only work on the machine that ran setup.

```sh
rly tokens add v10101a --repos cutenode/*   # prints the token once
rly tokens ls
rly tokens rm v10101a                        # closes its connections too
```

Adding a name that exists replaces its token.

## Join someone else's hub

```sh
RLY_TOKEN=rly_… npx @cutenode/rly setup --connect https://rly.example.workers.dev
```

It checks the hub says hello to that token, then saves both to config.json. On a machine that also owns a hub, `tail`, `wait` and `mirror` read the joined hub from then on, while `rly tokens` and `rly setup` keep using the hub you deployed, which config.json keeps under `owner.hub`. The admin token only ever goes to that one. `rly doctor` checks both and says which is which.

## The client

```sh
npm install --global @cutenode/rly
```

It needs a hub URL and a token, from `--hub` and `--token`, `RLY_HUB` and `RLY_TOKEN`, or `~/.config/rly/config.json`:

```json
{ "hub": "https://rly.example.workers.dev", "token": "rly_…" }
```

Run one `rly mirror` per machine. It holds the only connection to the hub and writes every event to files under `~/.local/state/rly/events/`, readable only by you. `rly tail` and `rly wait` read those files while a mirror runs and connect to the hub themselves when none does, so every agent on the machine shares one connection.

| Command | What it does |
| --- | --- |
| `rly mirror` | keeps the connection and writes the files below. `--since 0` backfills what the hub has |
| `rly tail` | prints matching events until stopped. Built for Claude Code's Monitor: `rly tail --json --pr 874` |
| `rly wait` | prints the first matching event and exits. `--timeout` defaults to 30m, up to 24d |
| `rly guide` | prints the guide for agents that ships in the package: setup, joining, reading events, tokens and fixes |
| `rly doctor` | checks Cloudflare sign-in, the deploy, its secrets, your token, each hook and its last delivery, and the mirror. Each problem comes with the command that fixes it. `--json` gives `{ok, hubs: {own, reads}, checks: [{name, status, detail, fix, hub, repo}]}` |

`tail` and `wait` filter with `--repo` (`owner/name`, `owner/*`), `--pr`, `--kind` and `--action`, each repeatable or comma-separated. `--since` takes a seq or a duration (`10m`), so an agent that just pushed can catch an event that beat it to the wait:

```sh
rly wait --pr 874 --kind workflow_run --action completed --since 5m --json
```

Every command takes `--json`. stdout only carries events, as the summary lines above, or a command's result, like the token `tokens add` makes. Status and errors go to stderr, as JSON with `--json`: errors look like `{"error", "why", "fix"}`.

| Exit code | Meaning |
| --- | --- |
| 0 | done, or `wait` found a match |
| 1 | error: no hub or token, the hub refused the token, a file couldn't be written |
| 2 | bad flags or arguments |
| 124 | `wait` timed out |

### Mirror files

```
events/all.jsonl                       every event
events/<owner>/<repo>/all.jsonl        that repo's events
events/<owner>/<repo>/pr-<n>.jsonl     events for one pull request
events/<owner>/<repo>/branch-<name>.jsonl
```

So `tail -F` on one file works too. Branch names are URI-encoded into one file name: `bnb/fix` is `branch-bnb%2Ffix.jsonl`, and a name too long for a file keeps a prefix and a hash. Names come from the hub, so mirror checks every repo, org and PR number and every final path stays inside the events folder. It drops and logs an event that fails. Workflow jobs and check runs go to PR and branch files only when they fail, so a first failure shows before its run ends without every queued job landing there. PR and branch files idle for 7 days are deleted, and an `all.jsonl` over 50 MB moves to `all.jsonl.1`. A line can repeat after a mirror crash, but `tail` and `wait` skip repeats.

After a reconnect or a restart, mirror writes a line rly makes itself:

```json
{"kind":"resumed","at":"…","seq":57,"from":51,"replayed":6,"downMs":42000}
```

It goes to every `all.jsonl`. Events from the gap were written above it, so nothing is lost. When `missed` (seqs retention dropped first) or `reset` (the hub started over) is set, it goes to every file, and whoever watches a pull request should reread its state once. `tail` prints the same line when it reconnects, and moves to the hub on its own if the mirror stops.

The client logs to `~/.local/state/rly/logs/` as NDJSON, never to stdout.

## The hub

One Cloudflare Worker with one Durable Object, on your account. It checks each delivery's `X-Hub-Signature-256`, stores it in SQLite with an increasing `seq`, then sends a one-line summary to every connected client allowed to see that repo. It keeps the last 7 days, up to 5,000 events, so a client that drops, sleeps or restarts picks up where it left off.

| Route | Who | What |
| --- | --- | --- |
| `GET /health` | anyone | `{"service":"rly","version","secrets":{"WEBHOOK_SECRET":"<sha-256>","ADMIN_TOKEN":"<sha-256>"}}`: each secret's SHA-256 (of `rly-secret:` and the value), or `null` when unset, never the value. Setup waits for these to match the secrets it just set |
| `POST /webhook` | GitHub | a delivery, signed with `WEBHOOK_SECRET` |
| `GET /events?since=<seq>` | a token | WebSocket of summaries: the backlog after `since`, then live ones. Leave out `since` for live only |
| `GET /events/<seq>` | a token | the full payload |
| `GET /admin/tokens` | `ADMIN_TOKEN` | list tokens (names, repos, last seen) |
| `PUT /admin/tokens/<name>` | `ADMIN_TOKEN` | create or rotate a token: `{"repos": ["cutenode/*"]}`. The token is shown once |
| `PATCH /admin/tokens/<name>` | `ADMIN_TOKEN` | change a token's repos and keep its value, so its open sockets stay: `{"repos": ["cutenode/*"]}` |
| `DELETE /admin/tokens/<name>` | `ADMIN_TOKEN` | revoke a token and close its sockets |

Tokens go in `Authorization: Bearer <token>`. The hub stores only their SHA-256. A token sees repos matching its patterns (`owner/name`, `owner/*` or `*`). Org-level events go to `owner/*` tokens, and events with no repo or org only to `*`.

Each summary looks like this:

```json
{"seq":42,"at":"2026-12-09T15:04:05.000Z","delivery":"…","kind":"workflow_run","action":"completed","repo":"cutenode/nodevu","prs":[874],"sha":"…","branch":"bnb/fix","name":"CI","id":123,"status":"completed","conclusion":"failure","url":"…","actor":"bnb"}
```

Fields GitHub doesn't send are left out, and `prs` is always there. Workflow runs from forks and all workflow jobs come without pull request numbers, so the hub fills `prs` from pull requests it has seen on the same branch of the same head repo, so a fork's `bnb/foo` never lands on yours. Pull requests GitHub lists into other repos, like a fork's upstream, are left out. A job is matched through its run, so subscribe the webhook to `workflow_run` as well as `workflow_job`.

The socket's first frame is `{"type":"hello","hub":<instance id>,"seq":<newest>,"oldest":<oldest kept>,"replay":<backlog size>}`, then each event comes as `{"type":"event","event":{…}}`. If `oldest` is past your `since + 1`, retention dropped events you hadn't seen. Seqs only compare within one hub instance: resume with `?since=<seq>&hub=<id>`, and a hub that was reset since replays everything it has. Send `ping` to get `pong`. Close code 4001 means the token was revoked.

### Schema changes

The hub's SQLite schema is versioned. Each change is a new file in `src/hub/migrations/` (`v002.ts`, then `v003.ts`), and a deployed hub runs the ones it hasn't on its next start, each in its own transaction. Never edit a migration a hub may have run: add the next one. Durable Objects refuse `PRAGMA user_version`, so the version is kept in the `meta` table.

### Run it locally

```sh
cp .dev.vars.example .dev.vars
pnpm dev
```

## Scripts

| Script | What it does |
| --- | --- |
| `pnpm dev` | runs the hub locally with `wrangler dev` |
| `pnpm build` | builds the CLI into `dist/cli` and bundles the hub into `dist/hub`, which `rly setup` deploys |
| `pnpm check` | everything CI runs: generated files, format, lint, types, tests with coverage. The CLI tests build first and run against the bundled hub |
| `pnpm deploy` | deploys the hub with `wrangler deploy` |
| `pnpm gen` | regenerates the indexes in `src/events/kinds`, `src/hub/migrations` and `src/cli/commands`, so adding a kind, a migration or a command is adding a file |

## Publishing

`.github/workflows/publish.yml` publishes `@cutenode/rly` to npm when a GitHub release is published, through npm trusted publishing with provenance, so no npm token is stored anywhere. Before the first release, add that workflow as a trusted publisher for the package on npmjs.com. A test checks what the package ships: `dist` without sources, specs or source maps, and `guide.md`.
