# Assistant Bot

A single-operator DevOps tool for two small Linux VPSs. The Master runs Telegram, the Vue dashboard and Cloudflare DNS coordination. The Worker runs a small HTTP agent over an encrypted connection from the Master.

[![CI](https://github.com/ThienHN0910/assistant-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/ThienHN0910/assistant-bot/actions/workflows/ci.yml)

| Capability | Support |
| --- | --- |
| Telegram and Dashboard | Status, restricted terminal, diagnostics, lifecycle operations and shared notes |
| VPS deploy | Prebuilt static ZIP from Telegram or public static GitHub commit from Telegram or Dashboard |
| Node backends deployed by older versions | List and remove |
| Vercel and Render | Experimental, disabled by default. Provider credentials and explicit opt-in are required. |

## Start here

1. Use the Node release recorded in [`.nvmrc`](.nvmrc). Install dependencies with `npm ci` on the Master and `npm ci --prefix agent` on the Worker.
2. Copy [`.env.example`](.env.example) to `.env` and fill in the settings for each role. Keep the file private. Use [`nodes.example.json`](data/nodes.example.json) as the Master topology template.
3. Follow the [operations runbook](docs/operations.md) for PM2, the Worker tunnel, updates and recovery. Use the [command map](docs/command-map.md) for Telegram syntax and Dashboard equivalents.

## Verify a change

```sh
npm ci
npm ci --prefix agent
npm run check:syntax
npm test
```

CI checks JavaScript syntax, runs the automated tests, and audits both dependency trees. The deployment tests use fixtures and mock infrastructure operations.

The repository uses GitHub issues and pull requests for changes. See the [agent instructions](AGENTS.md), [domain glossary](CONTEXT.md), and [architecture decisions](docs/adr).
