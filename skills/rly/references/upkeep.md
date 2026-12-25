# Setting up rly and keeping it healthy

`rly guide` covers setup, joining a hub, tokens, secrets and every doctor check. Run it and follow it. This page adds what tends to go wrong later.

## First time

- Ask the person for everything only they can do at once: a Cloudflare account and sign-in, and `gh` signed in as an admin of the repos. The guide lists them.
- Installed from a git checkout? Run `pnpm build` in it before every `rly setup`. Setup deploys the hub bundled in `dist/`, so a stale build deploys an old hub.
- After upgrading rly, the hub's owner reruns `rly setup --yes` so the hub matches the CLI. `rly doctor` warns when the versions differ.

## Keep the mirror running

Every agent's `wait` and `tail` share the mirror's one connection. Without it each connects to the hub on its own, and `rly pr` and `rly prs` go stale (they say so on stderr).

- macOS: `rly mirror --install` once. launchd starts it at login and restarts it when it stops. Its log is `~/.local/state/rly/mirror.log`.
- Elsewhere: run `rly mirror` under your init system. A second mirror exits 1, which is fine.

## Check health

Run `rly doctor --json` when a session starts, or when events you expected don't come, and do what each failed check's `fix` says. It calls GitHub for each hooked repo's webhook and last delivery, so don't run it in a loop.

- `ok` is false if any check failed, even for a repo you don't care about right now. Look at the checks for your repo, and the ones with no `repo`.
- A `delivery` failing with 401 means the webhook secret differs from the hub's: `rly setup --yes`.
- A `mirror` failure means launchd runs it but it isn't connected. Read its log, then `rly mirror --install` again.

## Gaps

- The hub keeps 7 days, up to 5,000 events. A machine that sleeps longer, or a repo with busy CI, can lose events. The mirror writes a `resumed` line with `missed` or `reset` and rereads open pull requests from GitHub on its own.
- A pull request missing from `rly pr` opened before the mirror first ran, or closed over 30 days ago. `rly sync --repo owner/name` reads the open ones.

## Clean up worktrees when a pull request merges

Name each repo's main checkout in `~/.config/rly/config.json` under `local`, so rly knows which worktree a pull request is on, and give `on` a command to run when one merges or closes:

```json
{
  "local": { "owner/name": "~/src/name" },
  "on": { "merged": "~/bin/rly-done.sh", "closed": "~/bin/rly-done.sh" }
}
```

The mirror runs it with `sh` from your home folder, once per pull request and event, with `RLY_EVENT`, `RLY_REPO`, `RLY_PR`, `RLY_BRANCH`, `RLY_HEAD`, `RLY_WORKTREE` and `RLY_CHECKOUT` set. rly deletes nothing itself, so the command checks first:

```sh
#!/bin/sh
# rly-done.sh: removes a merged or closed pull request's worktree when nothing in it would be lost.
set -eu
wt=$RLY_WORKTREE main=$RLY_CHECKOUT
[ -n "$wt" ] && [ -n "$main" ] && [ "$wt" != "$main" ] || exit 0
[ -z "$(git -C "$wt" status --porcelain)" ] || { echo "$wt has uncommitted work" >&2; exit 1; }
[ "$(git -C "$wt" rev-parse HEAD)" = "$RLY_HEAD" ] || { echo "$wt isn't at the pull request's last head" >&2; exit 1; }
git -C "$main" worktree remove "$wt"
[ "$RLY_EVENT" = merged ] && git -C "$main" branch -D "$RLY_BRANCH"
exit 0
```

- Comparing the worktree's `HEAD` with `RLY_HEAD`, the pull request's last head on GitHub, works for squash merges too, where the branch's commits never reach main.
- `git worktree remove` refuses a locked worktree. An agent still working in one after its merge can `git worktree lock` it.
- The command's exit code goes to rly's logs in `~/.local/state/rly/logs/`. `rly sync --json` lists what it ran under `reactions`.
