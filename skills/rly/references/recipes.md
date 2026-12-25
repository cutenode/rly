# rly recipes

Short POSIX sh scripts built on the `rly` CLI and `jq`. Each takes the repo as `owner/name`. Copy one, then change the filter to what you're waiting on.

## 1. Wait for a pull request's CI

Prints `success`, `failure`, `merged` or `closed` once the pull request's CI on its head settles, or it stops being open. Pass the commit you just pushed, so CI from the head before it doesn't count.

```sh
#!/bin/sh
# wait-ci.sh owner/name 123 [sha]
set -u
repo=$1 pr=$2 sha=${3:-} since=5m

while :; do
  state=$(rly pr "$repo#$pr" --json | jq -r --arg sha "$sha" '
    if .state != "open" then .state
    elif (.head // "" | startswith($sha)) | not then "pending"
    else .ci.state // "pending" end')
  case $state in success|failure|merged|closed) echo "$state"; exit 0 ;; esac
  event=$(rly wait --json --repo "$repo" --pr "$pr" --kind workflow_run --action completed --since "$since" --timeout 30m)
  case $? in
    0) since=$(printf '%s\n' "$event" | jq -r .seq) ;;
    124) ;;
    *) exit 1 ;;
  esac
done
```

- `--since 5m` on the first wait catches a run that finished between the read and the wait starting. Each later wait starts from the seq it last handled, so nothing that lands while it reads `rly pr` is lost.
- It reads `rly pr` after a timeout as well, so a missed wake costs at most 30 minutes.
- If `rly pr` says the pull request isn't in the store, it opened before the mirror first ran. Run `rly sync --repo owner/name` once.

## 2. Fall back to gh when rly can't see the repo

`rly wait` keeps retrying quietly while the hub is down, and a repo with no webhook never sends anything, so a timeout alone proves nothing. Check once with `rly doctor`, and poll `gh` slowly only while it fails. Doctor makes a few GitHub API calls per hooked repo, so this checks it every 15 minutes, not on every read.

```sh
#!/bin/sh
# wait-ci-fallback.sh owner/name 123 [sha]
set -u
repo=$1 pr=$2 sha=${3:-}

# True when no check fails for this repo, its org's webhook, or the hub itself.
rly_ok() {
  rly doctor --json 2>/dev/null | jq -e --arg r "$repo" --arg o "${repo%%/*}/*" \
    'all(.checks[]; .status != "fail" or (.repo != null and .repo != $r and .repo != $o))' >/dev/null
}

gh_state() {
  gh pr checks "$pr" -R "$repo" --json bucket --jq 'map(.bucket)
    | if any(.[]; . == "fail" or . == "cancel") then "failure"
      elif length == 0 or any(.[]; . == "pending") then "pending"
      else "success" end' 2>/dev/null
}

while :; do
  if rly_ok; then
    exec ./wait-ci.sh "$repo" "$pr" "$sha"
  fi
  echo "rly can't see $repo, reading gh every 3 minutes" >&2
  for _ in 1 2 3 4 5; do
    state=$(gh_state)
    case $state in success|failure) echo "$state"; exit 0 ;; esac
    sleep 180
  done
done
```

On a machine that joined someone else's hub, doctor can't see the webhooks. If events for a repo never come, ask the hub's owner to run `rly doctor`.

## 3. One tail, stopped by its PID

A pipeline hides the PID of `rly tail`, and stopping the reader doesn't stop the tail until it prints again. Give the tail a FIFO instead, so you know its PID and can stop exactly that process.

```sh
#!/bin/sh
# tail-jobs.sh owner/name: prints each failed job until stopped
set -u
repo=$1
fifo=${TMPDIR:-/tmp}/rly-tail.$$
mkfifo "$fifo"
rly tail --json --repo "$repo" --kind workflow_job --action completed --since 10m >"$fifo" &
tail_pid=$!
trap 'kill "$tail_pid" 2>/dev/null; rm -f "$fifo"' EXIT INT TERM

jq --unbuffered -c 'select(.conclusion == "failure")' <"$fifo"
```

Start it as a background job and keep its PID. In a harness that streams lines as notifications, each failed job arrives as one. When you're done, kill that PID, and the trap stops its tail.

## 4. Watch several pull requests, main and the queue

One tail covers everything a coordinator cares about in a repo. Pipe it through one `jq` filter, and on each line take one snapshot with `rly prs`.

```sh
#!/bin/sh
# watch-repo.sh owner/name '[101,102,103]'
set -u
repo=$1 prs=$2

rly tail --json --repo "$repo" --since 1m | jq --unbuffered -c --argjson prs "$prs" 'select(
  (.kind == "push" and .branch == "main")
  or .kind == "merge_group"
  or (.kind == "pull_request" and (.action | IN("enqueued", "dequeued", "closed", "reopened", "synchronize", "ready_for_review", "converted_to_draft")))
  or (any(.prs[]; IN($prs[])) and (
    .kind == "pull_request_review"
    or (.kind == "check_suite" and .action == "completed")
    or (.kind == "workflow_job" and .action == "completed" and (.conclusion | IN("failure", "cancelled", "timed_out")))
  ))
)'
```

- A merge or a push sends a burst of events within seconds. Read `rly prs --json --repo owner/name` once per burst, at most every 20 seconds or so, and compare it with the last read.
- Failed jobs are in the filter so a failure shows up before its run ends.
- Run it like recipe 3 if you need to stop it by PID.

## 5. Main's next CI run, each reported once

Prints main's next completed push run of one workflow, then the seq to pass next time, so a re-armed waiter never reports a run twice or skips one.

```sh
#!/bin/sh
# main-ci.sh owner/name [since]
set -u
repo=$1 since=${2:-1m}

while :; do
  event=$(rly wait --json --repo "$repo" --kind workflow_run --action completed --since "$since" --timeout 6h)
  case $? in 0) ;; 124) continue ;; *) exit 1 ;; esac
  since=$(printf '%s\n' "$event" | jq -r .seq)
  printf '%s\n' "$event" | jq -e '.branch == "main" and .prs == [] and .workflow == ".github/workflows/ci.yml"' >/dev/null || continue
  printf '%s\n' "$event" | jq -r '"main CI \(.sha[0:9]) run \(.id) \(.conclusion) \(.url)"'
  echo "next: main-ci.sh $repo $since"
  exit 0
done
```

`prs == []` keeps push runs. Pull request runs carry their numbers, and merge queue runs are on `gh-readonly-queue/` branches.

## 6. Worked example: macOS jobs no runner picked up

When GitHub has no hosted macOS runner free, it can cancel a job before it starts, with the annotation "The job was not acquired by Runner of type hosted even after multiple attempts". The run fails even though the code is fine. This catches the first one, confirms it with one API call, and exits.

```sh
#!/bin/sh
# not-acquired.sh owner/name [since]
set -u
repo=$1 since=${2:-10m}
fifo=${TMPDIR:-/tmp}/rly-notacq.$$
mkfifo "$fifo"
rly tail --json --repo "$repo" --kind workflow_job --action completed --since "$since" >"$fifo" 2>/dev/null &
tail_pid=$!
trap 'kill "$tail_pid" 2>/dev/null; rm -f "$fifo"' EXIT INT TERM

jq --unbuffered -r 'select(.conclusion == "cancelled" and (.name | test("macos"; "i")))
  | "\(.id) \(.url | capture("/runs/(?<r>[0-9]+)/").r) \(.branch // "-") \(.name)"' <"$fifo" | {
  while read -r job run branch name; do
    # Canceled for many reasons. Only this annotation means no runner took it.
    gh api "repos/$repo/check-runs/$job/annotations" --jq '.[].message' 2>/dev/null |
      grep -q 'not acquired by Runner of type hosted' || continue
    echo "not-acquired run=$run job=$job branch=$branch $name"
    kill "$tail_pid" # ends jq too, so the script exits
    exit 0
  done
  echo "rly tail stopped before a match" >&2
  exit 1
}
```

- Jobs get canceled all the time, by concurrency groups and newer pushes, so it asks GitHub only about canceled jobs whose name says macOS, once each. Change the `test` to match your job names, and keep `--since` short: a busy repo can cancel a thousand jobs in a day. A job's id is also its check run id.
- A job in a merge queue run has `prs: []`. Its pull request is in the branch: `jq -r '.branch | capture("/pr-(?<n>[0-9]+)-").n'`.
- Then rerun the failed jobs, `gh run rerun <run> -R owner/name --failed`, or for a merge queue run, add the pull request back to the queue.
- The loop runs in a subshell in most shells, so `exit` there ends only the loop. Killing the tail first lets `jq` see the end of the FIFO, and the whole script finishes.
