# Contributing

Thanks for helping keep agent rules honest.

## Ground rules

- **Zero runtime dependencies.** Node standard library only; TypeScript and
  `@types/node` are the only dev dependencies. This is a feature — CI installs
  stay instant and the supply-chain surface stays empty.
- **Facts, not style.** Drift Linter verifies executable references (paths,
  scripts, exported symbols). Proposals for readability/token/style scoring are out of scope.
- **False positives are bugs.** A linter that cries wolf gets deleted from
  CI. When in doubt, do not flag; when you add a check, add the
  false-positive cases it must *not* flag as tests first.
- **Verify vendor filenames.** New rule-file formats need a citation of the
  vendor's own documentation for the exact filename (e.g. Copilot reads
  `.github/copilot-instructions.md`).

## Development

```bash
npm ci
npm test          # builds, then runs node:test suites
npm run typecheck
node dist/src/cli.js . --fail-on warn   # dogfood on this repo
```

- Node 20+ (CI runs 20 and 22).
- Tests live in `test/` (`drift`, `baseline`, `changed`, `rename` and
  `symbol` suites); fixtures are built in temp dirs, no snapshot files.
- CLI behaviour is part of the contract: exit codes `0` (clean), `1`
  (drift), `2` (usage/config/IO error). Don't break them casually.

## Pull requests

- Branch from `main`, keep the change focused.
- Add tests for new behaviour, especially false-positive regressions.
- Update `CHANGELOG.md` under the unreleased section and the README tables if you add
  a check, config key, or flag.
- Make sure `npm test` passes before pushing.
