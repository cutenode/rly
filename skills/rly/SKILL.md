---
name: rly
description: Use when an agent waits on GitHub (CI runs or jobs, reviews, merges, the merge queue, main's CI) on a machine with rly, or reads a pull request's state, instead of polling gh. Also use when setting up rly, keeping its mirror healthy, or running a command when a pull request merges or closes.
---

# rly for agents

rly brings a repo's GitHub webhooks to the machine. One `rly mirror` holds the connection to the hub, and every agent reads events from its files with `rly wait` and `rly tail`, and pull request state from its store with `rly pr` and `rly prs`. Waiting this way costs no GitHub API calls, and the waiter wakes as soon as the event reaches the machine.

Not set up yet, or `rly` isn't on PATH? Run `rly guide` (or `npx @cutenode/rly guide`) and follow it. For keeping it running, see [references/upkeep.md](references/upkeep.md).

## Rules

1. Wait on events, don't poll. Anything a webhook announces (a run or job finishing, a review, a push, a merge, the queue) gets a `rly wait` or `rly tail`, never a `gh` loop or `sleep`. Read pull requests with `rly pr owner/name#123 --json` and `rly prs --json` instead of `gh pr view` or `gh pr checks`.
2. Always pass `--repo` with `--pr`. `--pr 123` alone matches #123 in every repo the token can see.
3. Count events from before you armed. After a push, pass `--since 5m`. When you re-arm a waiter, pass the `seq` of the last event you handled as `--since`, so nothing that landed in between is lost.
4. Wake, then read once. One event isn't the whole state: a `workflow_run` finishing doesn't mean every workflow has. After each wake, read `rly pr` and decide from `ci.state`, `reviewDecision`, `queue` and `state`. If it isn't settled yet, wait again from that event's seq.
5. Run waiters in the background. If your harness streams a command's lines as notifications (Claude Code's Monitor, for one), run `rly tail` there. Otherwise run `rly wait` as a background command and act on its exit. Loop on exit 124 for waits longer than one `--timeout`.
6. One tail per job, stopped by its PID. Record the PID when you start a tail and kill exactly that PID when you're done. Never `pkill rly` or `killall node`: other agents' tails and the mirror run under the same names. Killing a script doesn't kill the `rly wait` or `rly tail` it started, which then runs until its timeout, so give the script a trap that kills its child (recipe 3) or kill the script's process group.
7. Fall back only when rly can't see it. `rly wait` exits 1 when the hub refuses the token, but keeps retrying quietly until its timeout when the hub is down or the repo has no webhook. Run `rly doctor --json` once when you start. If a check for your repo, or one with no repo, fails, use `gh` instead, at most one read every 3 minutes, until doctor passes. See recipe 2.
8. Know what webhooks leave out.
   - GitHub sends no event when mergeability changes. Use `gh pr view --json mergeable,mergeStateStatus` for that, once per wake.
   - Merge queue runs and jobs carry `prs: []`. Match them on `branch`, which looks like `gh-readonly-queue/main/pr-123-<sha>`. `merge_group` events do name the pull request.
   - A `resumed` line with `missed` or `reset` means events may be gone. Read `rly pr` once, since the mirror resyncs its store from GitHub then.

## What to wait on

| You want | Filter |
| --- | --- |
| a pull request's CI to finish | `--repo o/n --pr 123 --kind workflow_run --action completed`, then `rly pr` until `ci.state` isn't `pending` |
| the first failed job, before its run ends | `--repo o/n --pr 123 --kind workflow_job --action completed`, keep `conclusion` of `failure`, `cancelled` or `timed_out` |
| a review | `--repo o/n --pr 123 --kind pull_request_review --action submitted` |
| a merge or close | `--repo o/n --pr 123 --kind pull_request --action closed`, then `rly pr` says `merged` or `closed` |
| merge queue entry and exit | `--repo o/n --pr 123 --kind pull_request --action enqueued,dequeued`, plus `--kind merge_group` (`status` is why a group ended) |
| a new push to a branch | `--repo o/n --kind push`, keep `branch` |
| main's CI after a merge | `--repo o/n --kind workflow_run --action completed`, keep `branch == "main"` and `prs == []` |

`--kind` and `--action` take comma-separated lists. Narrow further with `jq` on the JSON lines.

## Recipes

[references/recipes.md](references/recipes.md) has a short POSIX sh script for each:

1. Wait for a pull request's CI, re-arming from the last seq.
2. The same wait with a `gh` fallback when rly can't see the repo.
3. One tail under a background watcher, stopped by its PID.
4. Watch several pull requests, main and the queue with one tail.
5. Main's next CI run, each one reported once.
6. Worked example: catch macOS jobs GitHub cancels because no hosted runner took them.

## Labels

`rly link o/n#123 --owner <session> --note "waiting on review"` records who's on a pull request in the store, and `rly prs --json` shows it under `link`. Use it so agents sharing a machine can tell whose pull request is whose. An empty value clears it.
