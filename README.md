# Drift Linter


[![CI](https://github.com/guanyy07/drift-linter/actions/workflows/ci.yml/badge.svg)](https://github.com/guanyy07/drift-linter/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/drift-linter.svg)](https://www.npmjs.com/package/drift-linter)
[![license](https://img.shields.io/npm/l/drift-linter.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/drift-linter.svg)](./package.json)

**Typecheck the contract between your agent rules and your repo.**

`AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and Cursor rules rot silently: modules
get deleted, scripts get renamed, and your coding agent keeps following a map
of a repo that no longer exists. Drift Linter checks the *executable
contract* in those files — referenced paths and package scripts — against the
real repository, and can compile one source rules file into every agent
format so the copies cannot drift from each other either.

> **Positioning:** existing tools score rule *style* (token budget,
> structure, clarity). Drift Linter only verifies facts: does this path
> exist? does this script exist? Deterministic, zero-config to start, zero
> runtime dependencies, CI-friendly.

## Quick start

```bash
npx drift-linter .                  # lint the repo in the current directory
npx drift-linter . --fail-on warn   # strict mode: warnings fail too
npx drift-linter . --json           # machine-readable diagnostics
```

```console
$ npx drift-linter .
AGENTS.md:4  error  missing-script  Script "bootstrap" is not defined in the relevant package.json
AGENTS.md:15  warn  missing-path  Referenced path "docs/architecture.md" does not exist

2 problem(s) in 1 rule file(s)
```

Exit codes: `0` = no drift at or above `--fail-on`, `1` = drift found,
`2` = usage / config / IO error. See [`examples/`](./examples) for a drifted
repo and its fixed counterpart.

## What it checks

| Rule | Default severity | What it means |
| --- | --- | --- |
| `dead-link` | `error` | A Markdown link target does not exist (relative to the rule file or the repo root). |
| `missing-script` | `error` | A referenced `npm`/`pnpm`/`yarn`/`bun` script is not defined in the relevant `package.json`. |
| `missing-path` | `warn` | A path in a code span or `@import` does not exist. Warning by default so adopting on a legacy repo does not turn CI red on day one. |

Rule files discovered anywhere in the tree (outside `node_modules`, `dist`,
etc.): `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`,
`CONVENTIONS.md`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`,
`.github/instructions/*.instructions.md`, `.windsurf/rules/*.md`,
`.continue/rules/*.md`, `.claude/rules/*.md`, `.cursorrules`,
`.windsurfrules`, `.clinerules` — plus anything you add via config.

**Monorepos:** a script reference resolves against the nearest
`package.json` above the rule file *and* the repo root. Targeted commands
resolve against exactly the package they target — `cd packages/api && npm run start`,
`pnpm --filter @acme/web dev`, `yarn workspace @acme/api start`,
`npm -w @acme/web run build` — with no root fallback that would mask a
deleted script. Fan-out commands (`pnpm -r run build`,
`npm run test --workspaces`) check every workspace package. Selectors that
cannot be resolved are never flagged.

**False-positive control** is a design goal, not an afterthought. Never
flagged: URLs and URI schemes, anchors, image/badge links, absolute, `~`,
env-var (`$HOME`, `${VAR}`, `%APPDATA%`) and Windows paths, scoped packages,
version strings, dates, `host:port`, placeholders (`src/<mod>/x.ts`,
`path/to/file.ts`), globs, API routes (`/api/v1`), prose slash tokens
(`CI/CD`, `application/json`), build output (`dist/`, `coverage/`, ...),
`.env*` and `*.local.*` files, strikethrough text, removed lines in `diff`
fences, and package-manager builtins (`npm ci`, `pnpm dlx`, ...). Prose like
"yarn is great" is not a script reference.

Suppress a single line with `<!-- drift-ignore -->`, or the next line with
`<!-- drift-ignore-next-line -->`.

## Configuration

Optional `.drift-linter.json` in the repo root (or `--config <path>`).
Unknown keys and invalid values are errors (exit 2) — a typo must fail
loudly, not silently allow drift.

| Key | Type | Meaning |
| --- | --- | --- |
| `ignorePaths` | `string[]` | Referenced paths to never flag: exact path, directory prefix (`docs/legacy/`), or glob-lite (`*` = one segment, `**` = any depth). |
| `ignoreReferences` | `string[]` | Exact reference values to never flag (a path as written, a script name, or `script:<name>`). |
| `ignoreScripts` | `string[]` | Script names to never flag. |
| `exclude` | `string[]` | Rule files to skip, as repo-relative paths or glob-lite patterns (e.g. `examples/**`). |
| `ruleFiles` | `string[]` | Extra rule files: basenames (`AI_RULES.md`) or repo-relative paths (`docs/agent-rules.md`). |
| `severity` | `object` | Per-rule override: `{ "missing-path": "error" \| "warn" \| "off", ... }`. |

```json
{
  "ignorePaths": ["docs/legacy/", "generated/**"],
  "ignoreScripts": ["deploy"],
  "exclude": ["examples/**"],
  "severity": { "missing-path": "error" }
}
```

## Compile one source to every agent format

Write rules once, generate the per-tool copies:

```bash
npx drift-linter --compile rules.md --out .
# writes AGENTS.md, CLAUDE.md, GEMINI.md,
#        .github/copilot-instructions.md, .cursor/rules/project.mdc
```

Each output carries a generated-file header with a content hash. Compile
**refuses to overwrite** a differing existing file unless you pass `--force`
(and writes nothing at all in that case), so hand edits are never silently
clobbered. In CI, verify the copies are in sync without writing:

```bash
npx drift-linter --compile rules.md --out . --check   # exit 1 if stale
```

Use `--targets AGENTS.md,CLAUDE.md` to emit a subset.

## CI usage

Plain step:

```yaml
- run: npx drift-linter . --fail-on warn
```

Or the bundled composite GitHub Action:

```yaml
- uses: actions/checkout@v4
- uses: guanyy07/drift-linter@v0
  with:
    path: .
    fail-on: warn
```

## How it differs from other rule tools

| | Style/structure scorers | Markdown linters | **Drift Linter** |
| --- | --- | --- | --- |
| Question answered | "Are the rules well-written?" | "Is the Markdown well-formed?" | "Do the rules still match the repo?" |
| Checks paths/scripts exist | Sometimes, as one heuristic among many | No | Yes — that is the whole job |
| Output | Score / grade | Style warnings | Deterministic diagnostics with file:line |
| Cross-format compile | Rarely | No | Yes, with overwrite protection and `--check` |
| Runtime deps | Varies | Varies | Zero |

Drift Linter deliberately does **not** score clarity, token budgets or
structure, does not call an LLM, and does not check external HTTP links
(slow and flaky in CI). Pair it with a style tool if you want both.

## FAQ

**My rules mention a file that users create (`.env`, a config template
target). Will it flag?**
`.env*` and `*.local.*` are exempt. Anything else: add it to `ignorePaths`,
or put `<!-- drift-ignore -->` on the line.

**A path is mentioned as an example of what *not* to do.**
Strikethrough (`~~src/old.ts~~`) and removed lines in `diff` fences are
ignored. For prose, use `drift-ignore` or `ignoreReferences`.

**Why is `missing-path` only a warning?**
Code-span paths are the noisiest signal (examples, hypothetical files).
Dead links and missing scripts are unambiguous, so they are errors. Promote
it with `"severity": { "missing-path": "error" }` once your repo is clean,
or gate CI with `--fail-on warn`.

**Does it work in a non-JS repo?**
Yes. Path checks always run; script checks only run when a relevant
`package.json` exists.

**Absolute paths like `/src/index.ts`?**
Not flagged (they are usually routes or machine paths). Write repo-relative
paths (`src/index.ts`) to get them checked.

**What about scripts run through task runners (`turbo build`, `nx test`)?**
Not checked yet — see Roadmap. The underlying package scripts are still
checked wherever they are referenced directly.

## Roadmap

- [ ] Git-aware rename detection: suggest the replacement path for a dead
      reference, with a safe `--fix` for unambiguous 1:1 renames
- [ ] `--changed-only` / baseline mode for incremental adoption
- [ ] Task-runner awareness (`turbo`, `nx`) and `pnpm-workspace.yaml` globs
- [ ] Symbol-level checks (does `src/index.ts` still export `foo`?)
- [ ] SARIF output for GitHub code scanning

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Zero runtime dependencies and
false-positive regression tests are non-negotiable.

## License

MIT
