# rly

GitHub webhooks for local agents. You deploy a small hub to your own Cloudflare account, point your repos' webhooks at it, and every agent on your machine shares one connection instead of polling GitHub.

## Set up your own hub

You need a Cloudflare account (the free plan is enough) and `gh` signed in as an admin of the repos.

```sh
npx @cutenode/rly setup --repos cutenode/nodevu,cutenode/* --yes
```

Setup deploys the hub as a Worker named `rly` (change it with `--name`) and sets its secrets. It creates a token for this machine, adds a webhook to each repo (`owner/name`) or org (`owner/*`), and checks each webhook with a ping. Everything is saved to `~/.config/rly/config.json`, readable only by you. The secrets are stored only there, on the Worker and in GitHub's webhook settings.

Rerun setup any time. It keeps the secrets, the token and the repos, adds new repos, and resets any webhook setting that changed. `--repos` is only needed the first time. A repo is saved once its webhook works. `--name` and `--account-id` can't change after the first deploy.

| Flag | What it does |
| --- | --- |
| `--repos` | repos (`owner/name`) and orgs (`owner/*`) to add webhooks to, comma-separated or repeated |
| `--yes` | deploys without confirming. Required when no one is at the terminal |
| `--name` | the Worker's name, so its URL is `https://<name>.<subdomain>.workers.dev` |
| `--account-id` | the Cloudflare account, when wrangler sees more than one |
| `--timeout` | how long to wait for the hub, its secrets and the pings. Default 60s |
| `--json` | prints the result as one JSON object |

**Cloudflare:** run `npx --yes wrangler@4.171.0 login` once, or set `CLOUDFLARE_API_TOKEN`. The API token needs **Account > Workers Scripts > Edit** and **Account > Account Settings > Read**. With neither, setup prints a link to Cloudflare's token form with both filled in. Setup ignores any wrangler config or `.env` in your current folder.

**GitHub:** setup runs `gh api`, so `gh` must be signed in as an admin of each repo. Org webhooks also need the `admin:org_hook` scope: `gh auth refresh -h github.com -s admin:org_hook`. Each webhook sends JSON for every event kind rly summarizes.

### Tokens

Give each person or machine its own token, limited to the repos you pick. Run these commands on the machine that ran setup.

```sh
rly tokens add v10101a --repos cutenode/*   # prints the token once
rly tokens ls
rly tokens rm v10101a                        # closes its connections too
```

Adding a name that exists replaces its token.

### Secrets

Give someone a secret, like a read-only cache token, without pasting it into chat. Run this on the machine that ran setup, with the value on stdin:

```sh
pbpaste | rly secret grant v10101a sccache   # or: rly secret grant v10101a sccache < token.txt
rly secret list                              # every grant: user, name, when granted and last fetched
rly secret revoke v10101a sccache
```

`grant` reads `v10101a`'s SSH keys from `https://github.com/v10101a.keys` (ssh-ed25519 and ssh-rsa only) and encrypts the value to all of them with [age](https://age-encryption.org). The hub stores only that ciphertext. It refuses a user with no rly token of the same name, since that token is how they fetch it. Each grant rereads the keys and says when they changed since the last one.

`revoke` deletes the ciphertext from the hub. It doesn't rotate the secret: if they fetched it, they still have it. Rotate it where it was issued.

Both ends need `age` installed (`brew install age`, `apt install age`).

## Join someone else's hub

```sh
RLY_TOKEN=rly_… npx @cutenode/rly setup --connect https://rly.example.workers.dev
```

It checks the hub accepts the token, then saves both to config.json. If this machine also owns a hub, `tail`, `wait` and `mirror` read the joined hub from then on. `rly tokens` and `rly setup` still manage your own hub, saved under `owner.hub`. The admin token is only sent there. `rly doctor` checks both.

Then, to read a secret the hub's owner granted you:

```sh
rly secret get sccache        # prints the value, decrypted with ~/.ssh/id_ed25519 or ~/.ssh/id_rsa
rly secret get sccache --identity ~/.ssh/other_key
rly secret list               # yours only
```

The hub hands the ciphertext only to the token named for you, at most 30 times an hour, and only your SSH private key opens it. A key held only by an SSH agent, like 1Password's, can't decrypt: age needs the key file.

Until 0.1.0 is on npm, build it from git. `npm install -g github:cutenode/rly` won't work, since npm doesn't build git installs:

```sh
git clone https://github.com/cutenode/rly && cd rly
pnpm install && pnpm build && npm install -g .   # links the global rly to this checkout
```

## Read events

```sh
npm install --global @cutenode/rly
```

rly reads the hub URL and token from `--hub` and `--token`, `RLY_HUB` and `RLY_TOKEN`, or `~/.config/rly/config.json`:

```json
{ "hub": "https://rly.example.workers.dev", "token": "rly_…" }
```

Run one `rly mirror` per machine. It keeps one connection to the hub and writes every event to files under `~/.local/state/rly/events/`, readable only by you. `rly tail` and `rly wait` read those files, so every agent shares that connection. With no mirror running, each connects to the hub itself. On macOS, `rly mirror --install` has launchd start it at login and restart it whenever it stops. Its output goes to `~/.local/state/rly/mirror.log`, and `rly mirror --uninstall` removes it.

| Command | What it does |
| --- | --- |
| `rly mirror` | keeps the connection and writes the files below. `--since 0` replays everything the hub has. `--install` and `--uninstall` manage its launchd job on macOS |
| `rly tail` | prints matching events until stopped. Built for Claude Code's Monitor: `rly tail --json --pr 874` |
| `rly wait` | prints the first matching event and exits. `--timeout` defaults to 30m, up to 24d |
| `rly prs` | lists pull requests from the mirror's store, with CI on each head. `--state` (default `open`) and `--repo` filter |
| `rly pr owner/name#874` | one pull request from the store, with each check on its current head |
| `rly sync` | rereads open pull requests, their reviews and their heads' checks from GitHub through `gh`. `--repo` picks repos |
| `rly link owner/name#874 --owner <label> --note <text>` | labels a pull request in the store with who's on it and a note. An empty value clears it |
| `rly guide` | prints the setup and usage guide for agents |
| `rly doctor` | checks Cloudflare sign-in, the deploy, its secrets, your token, each webhook and its last delivery, and the mirror. Each problem comes with the command that fixes it. `--json` gives `{ok, hubs: {own, reads}, checks: [{name, status, detail, fix, hub, repo}]}` |

`tail` and `wait` filter with `--repo` (`owner/name`, `owner/*`), `--pr`, `--kind`, `--action` and `--conclusion`, each comma-separated or repeated. `--since` takes a seq or a duration (`10m`), so an event that arrived before the wait started still counts:

```sh
rly wait --pr 874 --kind workflow_run --action completed --since 5m --json
```

Every command takes `--json`. Events and results go to stdout. Status and errors go to stderr. With `--json`, an error looks like `{"error": "...", "why": "...", "fix": "..."}`.

| Exit code | Meaning |
| --- | --- |
| 0 | done, or `wait` found a match |
| 1 | error, or doctor found a problem. `fix` says what to do |
| 2 | bad flags or arguments |
| 124 | `wait` timed out |

### Mirror files

```
events/all.jsonl                       every event
events/<owner>/<repo>/all.jsonl        that repo's events
events/<owner>/<repo>/pr-<n>.jsonl     events for one pull request
events/<owner>/<repo>/branch-<name>.jsonl
```

- `tail -F` works on any one of these files.
- Branch names are URI-encoded into one file name: `bnb/fix` is `branch-bnb%2Ffix.jsonl`. A name too long for a file keeps a prefix and a hash.
- Workflow jobs and check runs go to pull request and branch files only when they fail. So a failure shows up before its run ends, and passing jobs stay out.
- Pull request and branch files idle for 7 days are deleted. An `all.jsonl` over 50 MB moves to `all.jsonl.1`.
- Mirror checks every name the hub sends, and drops and logs any event that would write outside the events folder.
- A line can repeat after a mirror crash. `tail` and `wait` skip repeats.
- On a full disk, mirror stops reading and waits for 64 MB free. Then it catches up from the hub, so nothing the hub still has is lost.

After a reconnect or restart, mirror writes a `resumed` line:

```json
{"kind":"resumed","at":"…","seq":57,"from":51,"replayed":6,"downMs":42000}
```

It goes to every `all.jsonl`, after the events from the gap. If `missed` (events expired before mirror read them) or `reset` (the hub was reset) is set, events may be gone. In that case the line goes to every file, and mirror rereads the open pull requests from GitHub into its store (see below), so `rly pr` has the state again. `tail` prints the same line when it reconnects, and moves to the hub on its own if the mirror stops.

### Pull request state

Mirror also folds `pull_request`, `pull_request_review`, `workflow_run`, `check_suite` and `merge_group` events into `~/.local/state/rly/prs.db` (SQLite, readable only by you), so agents read pull requests from there instead of asking GitHub. One row per pull request holds its title, author, branch, base, head, state, merge time, review decision and merge queue status. Every workflow run and check suite is kept per commit, a re-run replacing its earlier attempt, and `rly pr` and `rly prs` show the ones on the current head. Only owners, members and collaborators count toward the review decision. Text output drops control characters from names and URLs.

- On its first start, mirror folds the events already in `all.jsonl.1` and `all.jsonl`, then reads the open pull requests of the hooked repos from GitHub once.
- When the hub dropped events mirror hadn't read, or was reset, mirror runs the same resync: one GraphQL query per repo (two points per 50 open pull requests) for their heads, reviews and check suites, plus one `gh pr view` for each pull request it thought was open that GitHub no longer lists. `rly sync` does it by hand.
- The hooked repos are those named in `owner.repos`, plus each repo the store has seen. When `owner.repos` has `owner/*` entries, only seen repos matching one count.
- Closed pull requests are dropped 30 days after their last event, with their `rly link` labels, and checks on commits no open pull request points at after 7 days.
- Schema changes go in `src/cli/prs/migrations/`, one file per version, like the hub's.

To see which local worktree each pull request is checked out in, name your checkouts in config.json:

```json
{ "local": { "cutenode/rly": "~/GitHub/cutenode/rly" } }
```

`rly pr` and `rly prs` then run `git worktree list` once per checkout and show the worktree on each pull request's branch. A fork's pull request never gets one, since its branch name can match one of yours.

To act when a pull request merges or closes, like removing its worktree, give config.json commands under `on`:

```json
{ "on": { "merged": "~/bin/remove-worktree.sh", "closed": "~/bin/remove-worktree.sh" } }
```

- Mirror runs each command with `sh` from your home folder when a pull request the store saw open merges or closes, live or found by a resync. `rly sync` runs them for what it finds. The backfill never does.
- Each runs at most once per pull request and event, even after a reopen, and its exit code goes to the logs.
- They get `RLY_EVENT`, `RLY_REPO`, `RLY_PR`, `RLY_BRANCH`, `RLY_HEAD`, `RLY_WORKTREE` and `RLY_CHECKOUT`, empty when unknown.
- rly never deletes anything itself. The command does, so it should check first that the worktree is clean and pushed.

Logs go to `~/.local/state/rly/logs/` as NDJSON, never to stdout.

## Agent skill

[`skills/rly`](skills/rly/SKILL.md) is an [Agent Skill](https://agentskills.io) that teaches agents to wait on rly instead of polling GitHub, with recipes for CI, reviews, the merge queue and worktree cleanup. Install it with `npx skills add cutenode/rly`, or copy the folder into your agent's skills folder.

## The hub

One Cloudflare Worker with one Durable Object, on your account. It checks each delivery's `X-Hub-Signature-256`, stores it in SQLite with an increasing `seq`, then sends a one-line summary to every connected client allowed to see that repo. It keeps the last 7 days, up to 5,000 events, so a client that drops, sleeps or restarts picks up where it left off. Repos with busy CI can send 5,000 events in a few hours, so keep the mirror running.

| Route | Who | What |
| --- | --- | --- |
| `GET /health` | anyone | `{"service":"rly","version","secrets":{"WEBHOOK_SECRET":"<sha-256>","ADMIN_TOKEN":"<sha-256>"}}`: each secret's SHA-256 (of `rly-secret:` and the value), or `null` when unset, never the value. Setup waits for these to match the secrets it just set |
| `POST /webhook` | GitHub | a delivery, signed with `WEBHOOK_SECRET` |
| `GET /events?since=<seq>` | a token | WebSocket of summaries: the backlog after `since`, then live ones. Leave out `since` for live only |
| `GET /events/<seq>` | a token | the full payload |
| `GET /admin/tokens` | `ADMIN_TOKEN` | list tokens (names, repos, last used) |
| `PUT /admin/tokens/<name>` | `ADMIN_TOKEN` | create or replace a token: `{"repos": ["cutenode/*"]}`. The token is shown once |
| `PATCH /admin/tokens/<name>` | `ADMIN_TOKEN` | change a token's repos and keep its value, so its open connections stay: `{"repos": ["cutenode/*"]}` |
| `DELETE /admin/tokens/<name>` | `ADMIN_TOKEN` | revoke a token and close its connections |
| `GET /admin/secrets` | `ADMIN_TOKEN` | list grants (user, name, key ids, granted and last fetched). Never the ciphertext |
| `PUT /admin/secrets/<user>/<name>` | `ADMIN_TOKEN` | store a grant: `{"ciphertext": "<armored age>", "keys": [<GitHub key ids>]}`. Needs a token named `<user>` |
| `DELETE /admin/secrets/<user>/<name>` | `ADMIN_TOKEN` | delete a grant's ciphertext |
| `GET /secrets` | a token | the grants made to the user the token is named for |
| `GET /secrets/<name>` | a token | one of them: `{"name", "ciphertext"}`. 30 calls an hour per token, then 429 with `Retry-After` |

Tokens go in `Authorization: Bearer <token>`. The hub stores only their SHA-256. A token sees repos matching its patterns (`owner/name`, `owner/*` or `*`). Org-level events go to `owner/*` tokens, and events with no repo or org only to `*`.

Each summary looks like this:

```json
{"seq":42,"at":"2026-12-09T15:04:05.000Z","delivery":"…","kind":"workflow_run","action":"completed","repo":"cutenode/nodevu","prs":[874],"sha":"…","branch":"bnb/fix","name":"CI","id":123,"status":"completed","conclusion":"failure","url":"…","actor":"bnb"}
```

Fields GitHub doesn't send are left out, and `prs` is always there. Pull request events also carry `base`, `author` and, for a pull request from another repo, `fork: true`. Reviews carry the reviewer's `association` (GitHub's `author_association`), and workflow runs carry their `workflow` file. Workflow jobs carry the `runner` they ran on, left out when no runner picked the job up, like a queued job that GitHub cancelled. Workflow runs from forks and all workflow jobs come without pull request numbers. The hub fills `prs` from pull requests it has seen on the same branch of the same head repo, so a fork's `bnb/foo` never matches yours. Pull requests in other repos, like a fork's upstream, are left out. A job is matched through its run, so the webhook needs `workflow_run` as well as `workflow_job`. Setup adds both.

The socket's first frame is `{"type":"hello","hub":<instance id>,"seq":<newest>,"oldest":<oldest kept>,"replay":<backlog size>}`, then each event comes as `{"type":"event","event":{…}}`. If `oldest` is past your `since + 1`, events you hadn't seen expired. Seqs only compare within one hub instance. Resume with `?since=<seq>&hub=<id>`. If the hub was reset since then, it replays everything it has. Send `ping` to get `pong`. Close code 4001 means the token was revoked.

### Schema changes

The hub's SQLite schema is versioned. Each change is a new file in `src/hub/migrations/` (`v002.ts`, then `v003.ts`), and a deployed hub runs the new ones on its next start, each in its own transaction. Never edit a migration a hub may have run: add the next one. Durable Objects refuse `PRAGMA user_version`, so the version is kept in the `meta` table.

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
| `pnpm gen` | regenerates the indexes in `src/events/kinds`, `src/hub/migrations`, `src/cli/prs/migrations` and `src/cli/commands`, so adding a kind, a migration or a command is adding a file |

## Publishing

`.github/workflows/publish.yml` publishes `@cutenode/rly` to npm when a GitHub release is published, through npm trusted publishing with provenance, so no npm token is stored anywhere. Before the first release, add that workflow as a trusted publisher for the package on npmjs.com. A test checks what the package ships: `dist` without sources, specs or source maps, and `guide.md`.
