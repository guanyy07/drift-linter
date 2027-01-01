# Agent Rules

## Setup
- Run `npm ci` to install deps.
- Copy `config/local.example.json` to `config/local.json`.

## Commands
- `npm run dev` — start dev server
- `npm run lint` — run linter
- `npm test` — run unit tests

## Structure
- `src/agents/` — agent implementations; entry point `src/agents/index.js#createAgent`
- `scripts/setup-db.sh` — database bootstrap
- `docs/architecture.md` — design notes
