# rly guide for agents

rly delivers GitHub webhooks to agents on a machine. The person you're helping deploys a small hub (one Cloudflare Worker with a Durable Object) to their own Cloudflare account, points their repos' webhooks at it, and every agent on the machine shares one connection instead of polling GitHub.

Every command takes `--json`. Events and results go to stdout. Status and errors go to stderr, and with `--json` an error looks like `{"error": "...", "why": "...", "fix": "..."}`. When a command fails, run what `fix` says before trying anything else.

| Exit code | Meaning |
| --- | --- |
| 0 | done, or `wait` found a match |
| 1 | error, or doctor found a problem. `fix` says what to do |
| 2 | bad flags or arguments |
| 124 | `wait` timed out |

## Decide which setup this is

- **The person wants their own hub** (they own the repos): follow "Set up a hub".
- **Someone gave them a hub URL and a token**: follow "Join a hub".
- **Already set up**: run `rly doctor --json` and fix what it reports.

## Set up a hub

### What only the person can do

Ask for these first, all at once:

1. A Cloudflare account. The free plan is enough.
2. Cloudflare sign-in, one of:
   - `npx --yes wrangler@4.171.0 login`, approved once in their browser, or
   - an API token in `CLOUDFLARE_API_TOKEN`. Without either, `rly setup` prints a link to Cloudflare's token form with the permissions filled in: Account > Workers Scripts > Edit, and Account > Account Settings > Read.
3. `gh` signed in as an admin of every repo (`gh auth status`). For org-wide webhooks (`owner/*`) they must be an org admin and add a scope: `gh auth refresh -h github.com -s admin:org_hook`.

### Run it

```sh
npx @cutenode/rly setup --repos owner/name,owner/* --yes --json
```

- `--repos` takes `owner/name` for one repo or `owner/*` for every repo in an org, comma-separated or repeated. Don't list a repo its org already covers, or its events arrive twice. A repo is only kept once its webhook works.
- `--account-id <id>` is needed when wrangler can see more than one Cloudflare account. The error lists them.
- `--name <worker>` sets the Worker's name, the first part of its URL: `https://<name>.<subdomain>.workers.dev`. Default `rly`.
- `--name` and `--account-id` can't change after the first deploy: setup refuses rather than leave the old hub running.
- `--timeout` (default 60s) caps each wait: for the hub, for its secrets and for the pings.

It deploys the hub, sets its secrets, creates a token for this machine, creates or fixes a webhook on each repo, pings each webhook, and waits for the ping to arrive through the hub. The `--json` result looks like:

```json
{"hub":"https://rly.example.workers.dev","reads":"https://rly.example.workers.dev","worker":"rly","accountId":"…","version":"0.1.0","token":{"name":"laptop","issued":true},"hooks":[{"repo":"owner/name","id":123,"status":"created","drift":[],"removed":0,"ping":"received"}],"config":"/Users/…/.config/rly/config.json"}
```

A webhook with `"status": "failed"` carries `error` and `fix`. A webhook with `"ping": "missed"` means the ping didn't arrive before the timeout: run `rly doctor`.

Rerun setup any time, and after anything changes. It keeps the secrets, the token and the repos, adds new repos, and resets each webhook, its secret included.

Secrets live in `~/.config/rly/config.json` (mode 0600). The secrets are stored only there, on the Worker and in GitHub's webhook settings. Never print, copy or commit that file.

## Join a hub

```sh
RLY_TOKEN=rly_… npx @cutenode/rly setup --connect https://rly.example.workers.dev --json
```

It checks the hub accepts the token, then saves both. Pass the token in `RLY_TOKEN` rather than `--token`, which other processes can see. Keep it out of anything you print or commit. A machine can own one hub and read another: after `--connect`, `tail`, `wait` and `mirror` read the joined hub, while `rly tokens` keeps managing the one it deployed.

## Read events

For recipes that wait on CI, reviews and the merge queue, install the rly Agent Skill: `npx skills add cutenode/rly`.

Each event is one JSON line:

```json
{"seq":42,"at":"2026-12-09T15:04:05.000Z","delivery":"…","kind":"workflow_run","action":"completed","repo":"owner/name","prs":[874],"sha":"…","branch":"bnb/fix","name":"CI","id":123,"status":"completed","conclusion":"failure","url":"…","actor":"bnb"}
```

Fields GitHub doesn't send are left out. `prs` is always there. Pull request events also carry `base`, `author` and, for forks, `fork: true`. Reviews carry `association`, workflow runs their `workflow` file, and workflow jobs the `runner` they ran on, left out when no runner picked the job up. `tail` and `wait` filter with `--repo` (`owner/name`, `owner/*`), `--pr`, `--kind`, `--action` and `--conclusion`, each comma-separated or repeated.

### mirror: one connection per machine

Start one mirror per machine and leave it running. It holds the only connection to the hub and writes every event to files under `~/.local/state/rly/events/`, readable only by you. `tail` and `wait` read those files while it runs, and connect on their own when it doesn't.

On macOS, run `rly mirror --install` once: launchd starts the mirror at login and restarts it whenever it stops, so it outlives crashes, reboots and your session. Elsewhere, run it under your init system, or in the background: `nohup rly mirror >/dev/null 2>&1 &`. Only one can run. A second one exits 1, which is fine. On a full disk it waits for room, then catches up from the hub.

Its files. `tail -F` works on any one of them:

```
events/all.jsonl
events/<owner>/<repo>/all.jsonl
events/<owner>/<repo>/pr-<n>.jsonl
events/<owner>/<repo>/branch-<name>.jsonl   (name URI-encoded: bnb/fix is branch-bnb%2Ffix.jsonl)
```

### tail: a stream, for Claude Code's Monitor

```sh
rly tail --json --pr 874
rly tail --json --repo owner/name --kind workflow_run,check_run --action completed
```

Run it with the Monitor tool and each event arrives as a notification. It runs until stopped and reconnects on its own. A line with `"kind":"resumed"` means it reconnected. If that line has `missed` or `reset`, events may be gone: reread the pull request with `rly pr` once, since the mirror resyncs its store from GitHub then.

### wait: block until one event

For agents that can only run a command and read its output:

```sh
rly wait --json --pr 874 --kind workflow_run --action completed --since 5m --timeout 30m
```

It prints the first match and exits 0, or exits 124 at the timeout. Pass `--since 5m` (or a seq) after a push, so an event that arrived before the wait started still counts.

### The full payload

Summaries are short on purpose. Fetch one event's full GitHub payload when you need it:

```sh
curl -s -H "Authorization: Bearer $(jq -r .token ~/.config/rly/config.json)" https://rly.example.workers.dev/events/42
```

## Pull request state

The mirror also folds pull request, review, workflow run, check suite and merge queue events into `~/.local/state/rly/prs.db`. Read pull requests from there instead of asking GitHub:

```sh
rly prs --json                              # open ones. --state merged,closed or all, --repo owner/*
rly pr owner/name#874 --json                # one, with CI on its current head
rly link owner/name#874 --owner <session> --note "waiting on review"   # label it. "" clears
```

```json
{"repo":"owner/name","number":874,"title":"…","author":"bnb","branch":"bnb/fix","base":"main","head":"<sha>","fork":false,"state":"open","mergedAt":null,"url":"…","reviewDecision":"approved","queue":null,"link":{"owner":"<session>","note":null},"worktree":"/path/to/worktree","ci":{"sha":"<sha>","state":"failure","checks":[{"kind":"workflow_run","name":"CI","workflow":".github/workflows/ci.yml","status":"completed","conclusion":"failure","url":"…","at":"…"}]},"updatedAt":"…"}
```

- `state` is `open`, `merged` or `closed`. `ci.state` is `success`, `failure`, `pending`, or null before any check reports. Every run on the head counts, a re-run replacing its earlier attempt, so a passing run never hides a failing one. GitHub Actions' check suites are left out, since its workflow runs say the same.
- `reviewDecision` is the latest approval or change request of each owner, member or collaborator (`association`). Anyone else's review, and any from a hub that sends no association, counts for nothing: `changes_requested` wins, then `approved`, else null. An org member counts even without write access, and branch protection's required reviews aren't known.
- `queue` shows the merge queue: `queued` with the queue commit's CI, or why it left (`merged`, `dequeued`, `invalidated`).
- `link` is what `rly link` set, or null. `worktree` is the local worktree on the pull request's branch, when config.json's `local` names a checkout for its repo, like `{"local":{"owner/name":"~/src/name"}}`. Forks never get one.
- When no mirror is running, both print a `stale` warning on stderr.
- config.json's `on`, like `{"on":{"merged":"<command>","closed":"<command>"}}`, runs a command with `sh` once per pull request and event when one the store saw open merges or closes. It gets `RLY_EVENT`, `RLY_REPO`, `RLY_PR`, `RLY_BRANCH`, `RLY_HEAD`, `RLY_WORKTREE` and `RLY_CHECKOUT`. rly deletes nothing: the command checks a worktree is safe to remove, then removes it. `rly sync --json` lists the ones it ran under `reactions`.
- `rly sync --json` rereads the hooked repos' open pull requests, their reviews and their heads' checks from GitHub through `gh`. The mirror runs it on its own when the hub dropped events it hadn't read, so you rarely need to. A pull request missing from the store either closed over 30 days ago or opened before the mirror first ran: `rly sync` finds the open ones.

## Tokens

Run these on the machine that ran `rly setup`. Give each person or machine its own token:

```sh
rly tokens add v10101a --repos owner/*      # prints only the token on stdout, once
rly tokens ls --json                        # names, repos, last used. Never token values
rly tokens rm v10101a                       # revokes it and closes its connections
```

Adding a name that exists replaces its token. Send the token privately to the person it's for, with the join command `tokens add` prints on stderr.

## Secrets

The hub's owner can grant a GitHub user a secret that only their SSH key opens. Read one granted to you:

```sh
rly secret get sccache > ~/.config/sccache.env   # prints only the value, with no newline added
rly secret list --json                           # yours: name, grantedAt, fetchedAt
```

- It decrypts with `~/.ssh/id_ed25519`, then `~/.ssh/id_rsa`. Pass `--identity <file>` for another key. It needs `age` installed and the key file itself: a key held only by an SSH agent won't work.
- Send the value straight to where it's used. Never print it, log it or commit it.
- Each token gets 30 fetches an hour. Fetch once and keep the value, rather than fetching per build.

On the owner's machine, `pbpaste | rly secret grant <github-user> <name>` encrypts stdin to the user's GitHub SSH keys, `rly secret list` shows every grant, and `rly secret revoke <github-user> <name>` deletes one. Revoking doesn't rotate the value.

## Troubleshooting

Run `rly doctor --json` first. It returns:

```json
{"ok":false,"hubs":{"own":"https://…","reads":"https://…"},"checks":[{"name":"secrets","status":"fail","detail":"ADMIN_TOKEN isn't set","fix":"Run `rly setup --yes`","hub":"https://…"}]}
```

`ok` is false when any check failed. Warnings don't count. Each check's `fix` says what to run, or what to ask for.

| Check | What it means when it fails |
| --- | --- |
| `cloudflare` | wrangler isn't signed in. The person signs in, or sets `CLOUDFLARE_API_TOKEN` |
| `config` | no hub or token saved. Run setup, or `setup --connect` |
| `deploy` | the hub doesn't answer at its URL. The hub's owner reruns `rly setup --yes` |
| `secrets` | a secret is missing from the hub, or differs from config.json (only checked on the owner's machine). The hub's owner reruns `rly setup --yes` |
| `token` | the hub refused the token, or nothing answered. Get a new token from the hub's owner. On the owner's machine, rerun `rly setup --yes` |
| `hook` (printed as `webhook`) | a repo's webhook is missing or its settings changed: `rly setup --repos <repo> --yes`. When gh isn't signed in, `gh auth login` first |
| `delivery` | GitHub's last delivery failed. 401 means the secrets differ: `rly setup --yes`. No deliveries yet: ping it with the command given |
| `mirror` | a warning when no mirror runs, so each `tail` and `wait` connects on its own, or when nothing restarts it on macOS: `rly mirror --install`. A failure when launchd runs it but it isn't connected: read `~/.local/state/rly/mirror.log`, then `rly mirror --install` again |

Other things to know:

- GitHub sends no event when a pull request's mergeability changes. Check that with `gh pr view`.
- The hub keeps the last 7 days, up to 5,000 events.
- Logs go to `~/.local/state/rly/logs/` as NDJSON, never to stdout.
