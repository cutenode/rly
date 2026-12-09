# rly

GitHub webhooks for local agents. You deploy a small hub to your own Cloudflare account, point your repos' webhooks at it, and every agent on your machine reads events from one local connection instead of polling GitHub.

Work in progress: the hub and the local client work, one-command setup is next.

## The hub

One Cloudflare Worker with one Durable Object, on your account. It checks each delivery's `X-Hub-Signature-256`, stores it in SQLite with an increasing `seq`, then sends a one-line summary to every connected client allowed to see that repo. It keeps the last 7 days, up to 5,000 events, so a client that drops, sleeps or restarts picks up where it left off.

| Route | Who | What |
| --- | --- | --- |
| `POST /webhook` | GitHub | a delivery, signed with `WEBHOOK_SECRET` |
| `GET /events?since=<seq>` | a token | WebSocket of summaries: the backlog after `since`, then live ones. Leave out `since` for live only |
| `GET /events/<seq>` | a token | the full payload |
| `GET /admin/tokens` | `ADMIN_TOKEN` | list tokens (names, repos, last seen) |
| `PUT /admin/tokens/<name>` | `ADMIN_TOKEN` | create or rotate a token: `{"repos": ["cutenode/*"]}`. The token is shown once |
| `DELETE /admin/tokens/<name>` | `ADMIN_TOKEN` | revoke a token and close its sockets |

Tokens go in `Authorization: Bearer <token>`. The hub stores only their SHA-256. A token sees repos matching its patterns (`owner/name`, `owner/*` or `*`). Org-level events go to `owner/*` tokens, and events with no repo or org only to `*`.

Each summary looks like this:

```json
{"seq":42,"at":"2026-12-09T15:04:05.000Z","delivery":"…","kind":"workflow_run","action":"completed","repo":"cutenode/nodevu","prs":[874],"sha":"…","branch":"bnb/fix","name":"CI","id":123,"status":"completed","conclusion":"failure","url":"…","actor":"bnb"}
```

Fields GitHub doesn't send are left out, and `prs` is always there. Workflow runs from forks and all workflow jobs come without pull request numbers, so the hub fills `prs` from pull requests it has seen on the same branch of the same head repo, so a fork's `bnb/foo` never lands on yours. A job is matched through its run, so subscribe the webhook to `workflow_run` as well as `workflow_job`.

The socket's first frame is `{"type":"hello","seq":<newest>,"oldest":<oldest kept>,"replay":<backlog size>}`, then each event comes as `{"type":"event","event":{…}}`. If `oldest` is past your `since + 1`, retention dropped events you hadn't seen. Send `ping` to get `pong`. Close code 4001 means the token was revoked.

### Run it locally

```sh
cp .dev.vars.example .dev.vars
pnpm dev
```

## Scripts

| Script | What it does |
| --- | --- |
| `pnpm dev` | runs the hub locally with `wrangler dev` |
| `pnpm check` | everything CI runs: generated files, format, lint, types, tests with coverage |
| `pnpm deploy` | deploys the hub with `wrangler deploy` |
