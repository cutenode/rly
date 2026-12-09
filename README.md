# rly

GitHub webhooks for local agents. You deploy a small hub to your own Cloudflare account, point your repos' webhooks at it, and every agent on your machine reads events from one local connection instead of polling GitHub.

Work in progress.

## Scripts

| Script | What it does |
| --- | --- |
| `pnpm dev` | runs the hub locally with `wrangler dev` |
| `pnpm check` | everything CI runs: generated files, format, lint, types, tests with coverage |
| `pnpm deploy` | deploys the hub with `wrangler deploy` |
