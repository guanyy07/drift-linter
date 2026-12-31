# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-12-31

### Added

- Config file `.drift-linter.json`: `ignorePaths`, `ignoreReferences`,
  `ignoreScripts`, `exclude`, extra `ruleFiles`, and per-rule `severity`
  overrides (including `off`). Unknown keys and invalid values fail loudly
  with exit code 2 instead of being silently ignored.
- Monorepo-aware script resolution: nearest `package.json` upward from the
  rule file plus the repo root; `cd <dir> && ...`, `pnpm --filter`,
  `yarn workspace`, `npm -w/--prefix` target a specific package (no root
  fallback that would mask drift); `pnpm -r`, `npm --workspaces` and
  `yarn workspaces run` check every workspace package. Unresolvable
  workspace selectors are never flagged.
- More rule files: `GEMINI.md`, `.github/copilot-instructions.md`,
  `.github/instructions/*.instructions.md`, `.windsurf/rules/*.md`,
  `.continue/rules/*.md`, `.claude/rules/*.md`, `CLAUDE.local.md`,
  `CONVENTIONS.md`, `.cursorrules`, `.windsurfrules`, `.clinerules`.
- `@path` import references (Claude Code / Gemini CLI) are checked.
- `--compile` now also emits `GEMINI.md` and
  `.github/copilot-instructions.md`, stamps a generated-file header with a
  content hash, refuses to overwrite differing files without `--force`
  (exit 2, nothing written), and supports `--check` (exit 1 when outputs
  are missing or stale) and `--targets`.
- `--version`, complete `--help`, friendly errors for bad flags/values
  (exit 2), and `<!-- drift-ignore-next-line -->` suppression.
- GitHub Action (`action.yml`, composite) and CI workflow (Node 20/22).
- `examples/` with a drifted repo and its fixed counterpart.

### Fixed

- False positives: URLs and URI schemes, anchors, image/badge links,
  absolute/home/env-var/Windows paths, scoped packages, versions, dates,
  `host:port`, regex-like strings, acronym/prose slash tokens (`CI/CD`,
  `application/json`), build output (`dist/`, `coverage/`, ...), `.env*`
  and `*.local.*` files, strikethrough text, removed lines in `diff`
  fences, and manager builtins (`npm ci`, `pnpm dlx`, ...). Prose like
  "yarn is great" is no longer read as a script reference.
- Scripts are no longer flagged in repos with no `package.json` at all.

## [0.1.0] - 2026-12-31

### Added

- Initial release: dead-link, missing-path and missing-script checks for
  `AGENTS.md`, `CLAUDE.md` and `.cursor/rules/*.mdc`; `--json`,
  `--fail-on warn`; `--compile` to AGENTS/CLAUDE/Cursor formats;
  `<!-- drift-ignore -->` line suppression.
