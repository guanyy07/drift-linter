# Drift Linter


[![license](https://img.shields.io/github/license/guanyy07/drift-linter.svg)](./LICENSE)
[![release](https://img.shields.io/github/v/release/guanyy07/drift-linter.svg)](https://github.com/guanyy07/drift-linter/releases)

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

Not on npm yet — run it straight from GitHub (Node >= 20):

```bash
npx github:guanyy07/drift-linter#v1.0.0 .                  # lint the current repo
npx github:guanyy07/drift-linter#v1.0.0 . --fail-on warn   # strict: warnings fail too
npx github:guanyy07/drift-linter#v1.0.0 . --json           # machine-readable diagnostics
```

Real output, from the intentionally drifted repo in [`examples/`](./examples).
From a clone, `npm run demo` reproduces this plus the fixed repo and a
compile round-trip verbatim (CI runs it too, so the docs cannot drift):

```console
$ node dist/src/cli.js examples/drifted-repo
AGENTS.md:4  error  missing-script  Script "bootstrap" is not defined in the relevant package.json
AGENTS.md:10  error  missing-script  Script "test:unit" is not defined in the relevant package.json
AGENTS.md:14  warn  missing-path  Referenced path "scripts/setup-db.sh" does not exist
AGENTS.md:15  warn  missing-path  Referenced path "docs/architecture.md" does not exist

4 problem(s) in 1 rule file(s)
[exit 1]
$ node dist/src/cli.js examples/fixed-repo
drift-linter: OK (1 rule file(s) checked, no drift)
[exit 0]
```

Exit codes: `0` = no drift at or above `--fail-on`, `1` = drift found,
`2` = usage / config / IO error. See [`examples/`](./examples) for a drifted
repo and its fixed counterpart.

## What it checks

| Rule | Default severity | What it means |
| --- | --- | --- |
| `dead-link` | `error` | A Markdown link target does not exist (relative to the rule file or the repo root). Strict, because links have defined semantics. Links escaping the repo root are treated as sibling-checkout references and skipped, unless the target exists inside the repo (one `../` too many). |
| `missing-script` | `error` | A referenced `npm`/`pnpm`/`yarn`/`bun` script is not defined in the relevant `package.json` (see monorepo resolution below). |
| `missing-path` | `warn` | A path in a code span or `@import` exists **nowhere in the repo**. Rule files reference paths relative to the directory under discussion (`vs/workbench/browser/`, a bare `interface.ts` under a `src/` heading), so a reference that exists somewhere — including extensionless-import and compiled-name (`.js` → `.ts`) variants — is not drift. Warning by default so adopting on a legacy repo does not turn CI red on day one. |

**Known misses, by design** (false positives get linters deleted from CI;
these trade a little recall for a lot of precision): a short path that
exists in the wrong package (`src/index.ts` in a sibling) passes
`missing-path`; a common script name (`build`, `test`) defined in some
workspace package passes an untargeted reference from the root rules;
fixture/snapshot paths do *not* satisfy references that don't point into
fixtures, so deleted real files are not masked by test data; link
*fragments/anchors* are stripped, not validated (`docs/guide.md#setup`
checks the file, not the heading — anchor checking is link-checker
territory); Windows-style backslash paths (`docs\guide.md`) are not
checked. Targeted
commands (`--filter`, `cd <dir> &&`) and `dead-link` stay strict. Paths are
matched case-sensitively, so `.github/PULL_REQUEST_TEMPLATE.md` vs an actual
`pull_request_template.md` is reported — on Linux CI that *is* drift.

Rule files discovered anywhere in the tree (outside `node_modules`, `dist`,
etc.): `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`,
`CONVENTIONS.md`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`,
`.github/instructions/*.instructions.md`, `.windsurf/rules/*.md`,
`.continue/rules/*.md`, `.claude/rules/*.md`, `.cursorrules`,
`.windsurfrules`, `.clinerules` — plus anything you add via config.

**Monorepos:** a script reference resolves against the nearest
`package.json` above the rule file *and* the repo root; if neither defines
it, packages under the nearest package's subtree are checked too, because
package-level commands are routinely documented in the root rules ("run
these from within a package directory: `pnpm build:watch`"). A package's
own rules are never masked by a sibling package. The run-less form
(`pnpm tsx ...`) may also invoke a dependency binary, so dependency names
(plus known aliases like `typescript` → `tsc`) resolve it; explicit
`pnpm run tsx` must be a real script. Targeted commands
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
`.env*`, `*.local.*` and `*.generated.*` files, generated segments anywhere
in the path (`packages/next/dist/`, `wrangler-dist/cli.js`), tool-generated
hidden dirs (`.build/`, `.search-index/`), extension-only tokens
(`.spec.ts`), naming-convention examples (`kebab-case.ts`, `PascalCase.tsx`),
member expressions (`process.env`), ellipsis placeholders (`it/...`),
import specifiers and git refs (`next/link`, `origin/main`), `owner/repo`
tokens (`actions/checkout`, and this repo's own slug from `package.json`
repository / git origin), strikethrough text, removed lines in `diff`
fences, and package-manager builtins (`npm ci`, `pnpm dlx`, ...). Prose like
"yarn is great" is not a script reference. Symlinked rule files
(`CLAUDE.md -> AGENTS.md`) are checked once.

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
drift-linter --compile rules.md --out .
# writes AGENTS.md, CLAUDE.md, GEMINI.md,
#        .github/copilot-instructions.md, .cursor/rules/project.mdc
```

Each output carries a generated-file header with a content hash. Compile
**refuses to overwrite** a differing existing file unless you pass `--force`
(and writes nothing at all in that case), so hand edits are never silently
clobbered. In CI, verify the copies are in sync without writing:

```bash
drift-linter --compile rules.md --out . --check   # exit 1 if stale
```

Use `--targets AGENTS.md,CLAUDE.md` to emit a subset.

## CI usage

Plain step:

```yaml
- run: npx github:guanyy07/drift-linter#v1.0.0 . --fail-on warn
```

Or the bundled composite GitHub Action:

```yaml
- uses: actions/checkout@v4
- uses: guanyy07/drift-linter@v1.0.0
  with:
    path: .
    fail-on: warn
```

The action builds itself from source at the pinned ref, so it does not
depend on an npm publish.

## Validated on real repositories

v1.0.0 was tuned against the real rule files of 8 large repositories
(fetched via the GitHub API as fixtures: rule files + `package.json`s +
the full path tree; no code executed). Before tuning: 451 diagnostics,
7 of them errors. After: **47 diagnostics, 0 errors** — the remainder are
warnings about generated files, sibling/external-repo paths, hypothetical
files ("a PR can add `.husky/post-checkout`"), and a few plausible real
drifts. Runtime on the largest tree (next.js, ~38k files) is ~3s.

| Repository | Rule files | Diagnostics before → after |
| --- | ---: | ---: |
| microsoft/vscode | 45 | 306 → 35 |
| vercel/next.js | 13 | 40 → 10 |
| cloudflare/workers-sdk | 10 | 74 → 2 |
| facebook/react | 7 | 13 → 0 |
| vercel/ai | 5 | 12 → 0 |
| sveltejs/svelte | 1 | 4 → 0 |
| anthropics/claude-code | 1 | 1 → 0 |
| astral-sh/uv | 1 | 1 → 0 |

## How it differs from other rule tools

Compared by category, including where the other category is stronger:

| | Style/structure scorers | Markdown / link checkers | Rule-sync tools | Hand-written CI script | **Drift Linter** |
| --- | --- | --- | --- | --- | --- |
| Question answered | "Are the rules well-written?" | "Is the Markdown/linking sound?" | "Are the per-tool copies identical?" | Whatever you coded | "Do the rules still match the repo?" |
| Local paths exist | Sometimes, one heuristic among many | Links only, strict semantics | No | If you coded it | Yes: links strict, code-span paths exist-somewhere |
| Package scripts exist (incl. monorepo targeting) | Rarely | No | No | If you coded it | Yes (`--filter`, `cd … &&`, fan-out; `=` forms too) |
| External HTTP links / anchors | No | **Yes — their home turf; Drift Linter does not check these** | No | If you coded it | No (slow/flaky in CI; fragments stripped) |
| Cross-format compile | Rarely | No | Yes, often more formats | No | Yes, 5 targets, overwrite protection + `--check` |
| Output | Score / grade | Style/link warnings | Generated files | Whatever you coded | Deterministic diagnostics with file:line |
| False-positive controls | Varies | Ignore files | n/a | You maintain them | Built-in exemptions + `drift-ignore` + config |
| Runtime deps / network | Varies | Varies | Varies | Yours | Zero deps, offline, no LLM |

Drift Linter deliberately does **not** score clarity, token budgets or
structure, does not call an LLM, does not check external HTTP links or
anchors, and cannot make an agent *obey* rules — it only verifies that
what the rules reference still exists. Pair it with a style scorer and a
link checker if you want those layers too; they are complements, not
competitors it claims to replace.

## Performance

Reproduce with `npm run bench` (synthetic tree in a temp dir, warm OS
cache, includes rule discovery + package collection + suffix index;
`node_modules`/`.git`/`dist` skipped as in real runs). One run, Node v24:

```console
node v24.22.1 · lintRepo on synthetic tree (warm cache, incl. fs walk)
  1000 files · 100 references · 20 runs · 21.9 ms/op
 10000 files · 500 references · 5 runs · 130.6 ms/op
```

Absolute numbers vary by machine and filesystem; on the largest real tree
tried (next.js, ~38k files) a full run took ~3s (see validation below).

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

**It flagged a path that is an example of a future/hypothetical file.**
Drift Linter does not understand negation or migration prose ("don't put
things in `src/old/` anymore"). Use `<!-- drift-ignore -->` on that line or
`ignoreReferences` in config.

**Local passes, CI fails (or vice versa)?**
Matching is case-sensitive (Linux semantics) even on macOS/Windows, and
generated output present in your working tree but absent in a clean CI
checkout is exempt only for known generated locations — anything else
belongs in `ignorePaths`.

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
