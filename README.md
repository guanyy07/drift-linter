# Drift Linter


[![license](https://img.shields.io/github/license/guanyy07/drift-linter.svg)](./LICENSE)
[![release](https://img.shields.io/github/v/release/guanyy07/drift-linter.svg)](https://github.com/guanyy07/drift-linter/releases)

<p align="center"><img src="docs/assets/hero.png" alt="Drift Linter" width="100%"></p>

<p align="center"><a href="https://guanyy07.github.io/drift-linter/"><b>Website</b></a> · <a href="docs/assets/demo.gif">Demo GIF</a> · <a href="https://www.npmjs.com/package/drift-linter">npm</a></p>

<p align="center"><img src="docs/assets/demo.gif" alt="Drift Linter demo" width="100%"></p>
**Stop your AGENTS.md from lying to your coding agents.**

Typecheck the contract between your agent rules and your repo —
`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursor/rules/*` and friends.

`AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and Cursor rules rot silently: modules
get deleted, scripts get renamed, and your coding agent keeps following a map
of a repo that no longer exists. Drift Linter checks the *executable
contract* in those files — referenced paths, package scripts and
`path#symbol` exports — against the
real repository, and can compile one source rules file into every agent
format so the copies cannot drift from each other either.

> **Positioning:** existing tools score rule *style* (structure,
> clarity, tone). Drift Linter only verifies objective facts: does this
> path exist? does this script exist? Is the AGENTS.md chain already over
> the byte budget your agent loads, so the tail is silently truncated?
> Is a nested file contradicting — or verbatim-copying — its parent?
> Deterministic, zero-config to start, zero runtime dependencies, no
> network, no telemetry, CI-friendly.

## Quick start

> **Release status:** npm latest is **1.0.0**. This README describes the
> unreleased **1.1.0** on `main` — symbol checks, the structural/budget
> rules, SARIF, JUnit XML, GitHub annotations, GitLab Code Quality,
> baseline / changed-only mode,
> `--fix`, `init` scaffolding, and turbo/nx /
> pnpm-workspace awareness are not in the npm 1.0.0 package yet (the
> publish is pending npm Trusted Publishing setup; see
> [CHANGELOG.md](./CHANGELOG.md)). Until it lands, run those from a
> clone (`npm ci && npm run build`), and pin the GitHub Action to
> `main` rather than `v1.0.0` if you need its `format` / `since` inputs.

On npm (Node >= 20). **Zero
config**: no config file, no flags, sensible defaults (errors fail CI,
warnings don't — see [defaults](#zero-config-defaults)):

```bash
npx drift-linter .                  # lint the current repo
npx drift-linter . --fail-on warn   # strict: warnings fail too
npx drift-linter . --json           # machine-readable diagnostics
npx drift-linter . --sarif > drift.sarif  # GitHub code scanning
npx drift-linter . --junit > drift-junit.xml  # GitLab/Jenkins/Azure test reports
npx drift-linter . --github         # GitHub Actions annotations on the PR diff
npx drift-linter . --codequality > gl-code-quality-report.json  # GitLab MR widget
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

Structural drift is caught too — nested files contradicting their parent,
chains over the byte budget (real output from
[`examples/structural-repo`](./examples/structural-repo), which sets tiny
budgets in config so the example stays small; warnings don't fail CI
until you opt in):

```console
$ node dist/src/cli.js examples/structural-repo
AGENTS.md:1  warn  token-budget  Rule file is ~27 estimated tokens (budget 20): …
pkg/AGENTS.md:1  warn  oversized-instructions  AGENTS.md chain (AGENTS.md + pkg/AGENTS.md) is 185 bytes, over the 150-byte instruction budget (Codex default project_doc_max_bytes is 32768): …
pkg/AGENTS.md:3  warn  conflicting-directive  Package manager conflict: this file says use npm, but AGENTS.md:3 says use pnpm. …
pkg/AGENTS.md:3  warn  conflicting-directive  Directive conflict: this file requires `npm test`, but AGENTS.md:3 forbids it. …

4 problem(s) in 2 rule file(s)
[exit 0]
```

## Set up a repo (`init`)

Zero-config linting needs no setup, but committing config + CI is what
keeps drift out. One command scaffolds both:

```bash
npx drift-linter init .            # write the two files below
npx drift-linter init . --dry-run  # preview paths + full contents, write nothing
```

It writes exactly two files. `.drift-linter.json` starts as the two
most-tweaked keys at their empty defaults — JSON has no comments and
unknown keys are errors, so there is no `_comment` field and no copied
scalar defaults to freeze; see [Configuration](#configuration) for
every key:

```json
{
  "exclude": [],
  "severity": {}
}
```

`.github/workflows/drift-linter.yml` runs the bundled Action on every
push and pull request with inline PR-diff annotations (excerpt;
`--dry-run` prints the exact file, comments included):

```yaml
name: drift-linter
on:
  push:
  pull_request:
jobs:
  drift-linter:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: guanyy07/drift-linter@main
        with:
          format: github
          fail-on: error
```

The Action is pinned to `@main` for now because the `format` / `since`
inputs are ahead of the latest release tag; the generated file explains
how to pin a release tag instead (see [CI usage](#ci-usage)).

`init` never silently overwrites: if either target exists with
different content, it writes **nothing**, lists the conflicts and exits
2 — pass `--force` to overwrite. Files already identical are reported
`unchanged` (exit 0), so re-running is safe. `--dry-run` is a preview,
not a check: conflicts are reported in the preview but do not fail it.
The output also lists the rule files detected in the repo, so you can
see what CI will check once you commit; if there are none yet, it says
so (not an error — add an `AGENTS.md` and it will be checked). Note
`init` is a subcommand: to lint a directory literally named `init`,
pass `./init`.

## What it checks

| Rule | Default severity | What it means |
| --- | --- | --- |
| `dead-link` | `error` | A Markdown link target does not exist (relative to the rule file or the repo root). Strict, because links have defined semantics. Links escaping the repo root are treated as sibling-checkout references and skipped, unless the target exists inside the repo (one `../` too many). |
| `missing-script` | `error` | A referenced `npm`/`pnpm`/`yarn`/`bun` script — or a `turbo` task / `nx` target / `make` target — is not defined where it should be (see monorepo resolution below). |
| `missing-symbol` | `error` | A `path#symbol` reference (`src/index.ts#createAgent`) names an export the file no longer has — or a symbol in a non-JS/TS source file, which cannot be verified. Opt-in syntax, so an error by default; anything the static scan cannot decide is never flagged (see [symbol-level checks](#symbol-level-checks)). |
| `oversized-instructions` | `warn` | The AGENTS.md chain (root → nested, `AGENTS.override.md` wins its directory) exceeds the 32 KiB budget Codex loads by default (`project_doc_max_bytes`): the tail is truncated and deeper files can be dropped entirely. Reported once, where the chain first crosses. Raise `maxInstructionBytes` if you raised the Codex limit. |
| `token-budget` | `warn` | A rule file exceeds ~4,000 estimated tokens (CJK ≈ 1 token/char, else ~4 chars/token — an estimate, not a tokenizer). It is paid on every agent turn. `maxRuleFileTokens` configures it; `0` disables. |
| `shadowed-rule-file` | `warn` | `AGENTS.md` sits next to `AGENTS.override.md` in the same directory: Codex reads the override only, so the plain file never reaches the agent. |
| `conflicting-directive` | `warn` | A nested rule file contradicts its nearest ancestor on an objective slot: package manager ("use pnpm" vs "use npm" / "never use npm") or polarity around an exact backticked token ("never run `npm test`" vs "always run `npm test`"). No semantic judgement — if it cannot be pointed at two lines, it is not reported. Intentional overrides suppress with `drift-ignore`. |
| `duplicate-instructions` | `warn` | A nested file copies ≥5 long lines (≥400 bytes in total) verbatim from its ancestors: inheritance already delivers them, so the copies only burn the shared byte/token budget twice. |
| `unreadable-file` | `error` | A discovered rule file could not be read; reported as a diagnostic instead of aborting the run. |
| `missing-path` | `warn` | A path in a code span or `@import` exists **nowhere in the repo**. Rule files reference paths relative to the directory under discussion (`vs/workbench/browser/`, a bare `interface.ts` under a `src/` heading), so a reference that exists somewhere — including extensionless-import and compiled-name (`.js` → `.ts`) variants — is not drift. Warning by default so adopting on a legacy repo does not turn CI red on day one. |

**Known misses, by design** (false positives get linters deleted from CI;
these trade a little recall for a lot of precision): a short path that
exists in the wrong package (`src/index.ts` in a sibling) passes
`missing-path`; a common script name (`build`, `test`) defined in some
workspace package passes an untargeted reference from the root rules;
fixture/snapshot and generated-output paths do *not* satisfy
multi-segment references that don't point into them, so deleted real
files are not masked by test data or a stale build (a *bare* reference —
`width.toml`, `pass/` — is shorthand for the file under discussion,
often a fixture case, and is satisfied by fixture/generated copies);
Markdown
*fragments/anchors* are stripped, not validated (`docs/guide.md#setup`
checks the file, not the heading — anchor checking is link-checker
territory; on JS/TS files `#name` is a symbol reference instead, see
below, while `#L10` line anchors stay stripped); Windows-style
backslash paths (`docs\guide.md`) are not
checked. Targeted
commands (`--filter`, `cd <dir> &&`) and `dead-link` stay strict. Paths are
matched case-sensitively, so `.github/PULL_REQUEST_TEMPLATE.md` vs an actual
`pull_request_template.md` is reported — on Linux CI that *is* drift.

Rule files discovered anywhere in the tree (outside `node_modules`, `dist`,
etc.): `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`,
`GEMINI.md`, `CONVENTIONS.md`, `.cursor/rules/**/*.mdc` and `**/*.md`,
`.github/copilot-instructions.md`,
`.github/instructions/**/*.instructions.md`, `.windsurf/rules/*.md`,
`.continue/rules/*.md`, `.claude/rules/**/*.md`, `.cursorrules`,
`.windsurfrules`, `.clinerules` and `.clinerules/*.md` — plus anything
you add via config.

**Monorepos:** a script reference resolves against the nearest
`package.json` above the rule file *and* the repo root; if neither defines
it, packages under the nearest package's subtree are checked too, because
package-level commands are routinely documented in the root rules ("run
these from within a package directory: `pnpm build:watch`"). A package's
own rules are never masked by a sibling package. The run-less form
(`pnpm tsx ...`) may also invoke a dependency binary, so dependency names
(plus known aliases like `typescript` → `tsc`) resolve it, and run-less
manager builtins (`pnpm i`, `pnpm rebuild`, `yarn dedupe`, ...) are not
scripts at all; explicit `pnpm run tsx` must be a real script — even
when the name collides with a builtin (`bun run build` is the build
script, `bun build` is the bundler; `npm run ci` likewise), while
`pnpm t` / `npm tst` are the documented aliases for the `test` script. Targeted commands
resolve against exactly the package they target — `cd packages/api && npm run start`,
`pnpm --filter @acme/web dev`, `pnpm run -F docs test:local` (selector
flags after `run` count too), `yarn workspace @acme/api start`,
`npm -w @acme/web run build` — with no root fallback that would mask a
deleted script. Fan-out commands (`pnpm -r run build`,
`npm run test --workspaces`) check every workspace package. Selectors that
cannot be resolved are never flagged.

**False-positive control** is a design goal, not an afterthought. Never
flagged: URLs and URI schemes, anchors, images (including a badge's
image — the link wrapping a badge, `[![alt](img)](docs/guide.md)`, is
checked like any other link), absolute, `~`,
env-var (`$HOME`, `${VAR}`, `%APPDATA%`) and Windows paths, scoped packages,
version strings, dates, `host:port`, placeholders (`src/<mod>/x.ts`,
`path/to/file.ts`), globs, API routes (`/api/v1`), prose slash tokens
(`CI/CD`, `application/json`), build output (`dist/`, `coverage/`, ...),
`.env*`, `*.local.*` and `*.generated.*` files, generated segments anywhere
in the path (`packages/next/dist/`, `wrangler-dist/cli.js`), tool-generated
hidden dirs (`.build/`, `.search-index/`), extension-only tokens
(`.spec.ts`), naming-convention examples (`kebab-case.ts`, `PascalCase.tsx`),
member expressions (`process.env`), ellipsis placeholders (`it/...`,
`src/…/`), symbol placeholders (`worker-♫/`),
import specifiers and git refs (`next/link`, `origin/main`), `owner/repo`
tokens (`actions/checkout`, and this repo's own slug from `package.json`
repository / git origin), strikethrough text, removed lines in `diff`
fences, HTML comments (commented-out references and directives are retired
text), Markdown link/anchor syntax quoted in a code span
(`` `[guide](docs/x.md)` `` is an example, not a link) or escaped
(`\[not a link](docs/x.md)` is literal text; escapes inside a real
link's text or destination, `[a\]b](docs/my\_file.md)`, resolve),
anti-examples
immediately governed by a negation ("`test/` (NOT `spec/` …)"),
`owner/repo` slugs named as repos ("`supabase/troubleshooting` repo"),
branch-name prefixes ("Branch names must start with `claude/`"),
`compile_commands.json`, `generated.*` files, cargo `target/` dirs
anywhere in the path, `foo` placeholder example names
(`no_foo_bar.rs`), and package-manager
builtins (`npm ci`, `pnpm dlx`, ...). Prose like
"yarn is great" is not a script reference, but an explicit `run` form
is a command wherever it sits in the sentence — "before merging, run
npm run deploy", a bullet or numbered item without backticks — and is
checked like the backticked form. Symlinked rule files
(`CLAUDE.md -> AGENTS.md`) are checked once.

Non-ASCII paths (`docs/指南.md`, `docs/café.md`) are checked like any
other reference, with NFC/NFD normalisation so macOS-created filenames
match on Linux CI.

Suppress a single line with `<!-- drift-ignore -->`, or the next line with
`<!-- drift-ignore-next-line -->`.

### Zero-config defaults

No `.drift-linter.json` required. Out of the box: rule files are
discovered across the tree; `dead-link` / `missing-script` /
`missing-symbol` / `unreadable-file` are errors and fail the run;
`missing-path` and the
structural/budget rules (`oversized-instructions`, `token-budget`,
`shadowed-rule-file`, `conflicting-directive`,
`duplicate-instructions`) are warnings and **do not** fail CI until you
opt in with `--fail-on warn` or a severity override — adopting on a
legacy repo must not turn CI red on day one. Byte budget defaults to
Codex's 32 KiB; token budget to ~4,000 estimated tokens per file. Every
default is overridable in config; unknown config keys are errors, so a
typo fails loudly instead of silently allowing drift.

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
| `maxInstructionBytes` | `number` | AGENTS.md chain byte budget (default `32768`; `0` disables `oversized-instructions`). Set it to match a raised Codex `project_doc_max_bytes`. |
| `maxRuleFileTokens` | `number` | Per-file estimated-token budget (default `4000`; `0` disables `token-budget`). |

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

## Adopting on a repo that already has drift (baseline ratchet)

You do not have to fix every existing problem before CI can go green.
Record today's drift as known debt, commit the baseline, and from then
on only **new** drift fails:

```sh
npx drift-linter --update-baseline   # writes .drift-baseline.json
npx drift-linter                     # auto-loads it; known drift suppressed
```

Baseline identity is file + rule + reference + count — line numbers and
message wording are excluded, so moving a paragraph does not resurrect
baselined debt, while a second copy of a baselined problem beyond the
recorded count still surfaces. Entries whose problem got fixed are
reported as **stale**; re-run `--update-baseline` to prune them, so the
baseline only ever shrinks. `--baseline <path>` relocates the file and
`--no-baseline` ignores it for a full-picture run.

The other half of incremental adoption is **changed-only mode**: report
only drift the current change could have caused — the rule file changed,
the referenced path was deleted/renamed, a script manifest
(`package.json`, `turbo.json`, …) changed, or the drift-linter config
changed. Pre-existing drift elsewhere stays hidden (and is counted):

```sh
npx drift-linter --changed-only          # vs HEAD + working tree
npx drift-linter --since origin/main     # PR mode: origin/main...HEAD
```

Renames contribute both paths, so renaming `src/keep.ts` surfaces the
`AGENTS.md` line that still references it even though `AGENTS.md` itself
is untouched. It composes with the baseline ratchet, and JSON output
gains a `changedOnly: {changedFiles, hidden}` summary. In the GitHub
Action, pass `since: ${{ github.event.pull_request.base.sha }}` with
`actions/checkout` at `fetch-depth: 0`.

## When a referenced file moved (rename suggestions + `--fix`)

A dead path is far more actionable when it says where the file went.
When a reference is dead, drift-linter looks for exactly one candidate,
strongest evidence first:

1. **Git-recorded rename** — `git log`/`git diff -M` shows
   `src/old.ts -> src/new.ts` (chains resolve, the newest rename of a
   recreated path wins, a unanimously renamed directory carries the
   files under it). The diagnostic says so, JSON/SARIF carry
   `suggestion`/`suggestionSource`/`fix`, and `--fix` rewrites it:

   ```sh
   npx drift-linter --fix   # fixed AGENTS.md:3  src/old.ts -> src/new.ts
   ```

2. **Moved-file heuristic** — exactly one non-fixture file in the repo
   has that basename: `a file with that name exists at "ui/widget.ts"
   (moved?)`. Suggestion only.
3. **Same-stem heuristic** — cited `src/widget.js`, on disk
   `src/widget.ts` in the same directory. Suggestion only.

Ambiguity means silence, not a guess list: two same-name files, a
generic name (`index.ts`, `README.md`, …), or a rename target that was
itself later deleted produce no suggestion. `--fix` is deliberately
narrow — only git-confirmed 1:1 renames, only the diagnostic's own
line, only whole-path occurrences (`src/old.ts.bak` is untouched),
symlinked rule files refused, heuristic suggestions never applied —
and it re-lints afterwards so the exit code reflects what remains.
Git history is read only when a dead path was found (newest 1000
commits, bounded), so clean repos never pay for it; outside a git repo
the heuristics still work. Library: `lintRepo(root, { renames })`,
`parseGitRenames`, `applyFixes`.

## Symbol-level checks

Paths rot, and so do the exports your rules point agents at. Name one
with `path#symbol` in a code span, a Markdown link or an `@import`, and
drift-linter checks the file still exports it:

```markdown
- Entry point: `src/index.ts#createAgent`; default export: `src/widget.tsx#default`
- See [the API](src/api.ts#fetchUser) and @src/util.ts#debounce
```

```console
AGENTS.md:3  error  missing-symbol  Symbol "createAgents" is not exported by "src/index.ts" — did you mean "createAgent"?
```

Semantics, deliberately narrow (a hand-written, zero-dependency scan —
no TypeScript compiler, comments/strings/template literals/regexes
masked out so a mentioned `export` cannot satisfy a reference):

- **What counts as an export:** `export const/function/class/interface/
  type/enum/namespace` declarations (including destructuring and
  multi-declarator lists), `export { foo, bar as baz }`,
  `export { foo } from "./x"`, `export * as ns from "./x"`, type-only
  exports, string-named exports, and the CommonJS shapes
  (`exports.foo =`, `module.exports = { foo }`,
  `Object.defineProperty(exports, "foo", ...)`). `#default` means
  `export default` or `export { x as default }`.
- **`export * from`:** relative specifiers are followed (chains and
  cycles included), so re-exported names count. `export *` never
  re-exports the default, so `#default` is decidable either way. An
  external (`export * from "some-package"`) or unresolvable re-export,
  and dynamic export sets (`module.exports = buildExports()`,
  `export = foo`), make a named symbol **unverifiable — never
  flagged**, rather than guessed at.
- **Resolution** mirrors the path rules: exact file first (rule-file
  directory, then repo root — nearest wins), then module variants
  (extensionless `src/entry#boot`, directory index `src/feature#Widget`,
  compiled name `src/compiled.js#run` citing `compiled.ts`). Code-span
  references also resolve by suffix anywhere in the repo, like
  `missing-path`: with several candidate files the symbol only has to
  exist in one, and is flagged only when every candidate definitively
  lacks it. Links stay strict, like `dead-link`.
- **A missing file is one diagnostic, not two:** you get the usual
  `missing-path` / `dead-link` (reference shown with the symbol,
  rename suggestion included when unambiguous), never an additional
  `missing-symbol`. `--fix` **never rewrites symbol references** —
  which symbol the moved file exports under is a human decision.
- **Only JS/TS** (`.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`, or
  extensionless). A symbol reference into another language's source
  (`scripts/tool.py#main`) is a `missing-symbol` error saying it
  cannot be verified — fail-closed, not silently passed. Fragments on
  Markdown/data/config files are anchors/pointers, not symbols, and
  keep their old meaning: `docs/guide.md#setup` and
  `package.json#scripts` check the file only, as does the GitHub line
  anchor `src/index.ts#L10`.
- **Interplay:** baseline identity includes the symbol
  (`src/index.ts#foo` and `src/index.ts#bar` are separate debt);
  `--changed-only` surfaces symbol drift when the rule file or the
  referenced file changed; SARIF carries the `missing-symbol` rule id
  and a `symbol` property; `severity`, `ignoreReferences`
  (`"src/index.ts#foo"`), `ignorePaths` and `drift-ignore` all apply.
  Library: `extractExports(source)`, `parsePathRef`.

Known limits, all in the miss-not-false-positive direction: exports
inside `declare module` / `namespace` blocks and JSX text that
literally reads `export const foo` count as exports; a re-export
target changed without its re-exporting file is not surfaced by
`--changed-only`.

## CI usage

`drift-linter init` (above) generates a ready-made workflow; the
pieces below are for wiring it up by hand.

Plain step:

```yaml
- run: npx drift-linter . --fail-on warn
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
depend on an npm publish. Its `format` input accepts `text` (default),
`json`, `sarif`, `junit`, `github` and `codequality` (the last is
mainly for GitLab CI; the Action accepts it for parity).

### GitHub Actions annotations (`--github`)

SARIF needs a code-scanning upload (and the permissions that go with
it); `--github` prints [workflow-command
annotations](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands)
to stdout instead, so drift lands inline on the PR diff with no upload
and no extra permissions:

```yaml
- uses: actions/checkout@v4
- uses: guanyy07/drift-linter@main
  with:
    format: github
    since: ${{ github.event.pull_request.base.sha }}  # optional: PR mode
```

(or plainly `npx drift-linter . --github` in a `run:` step.) One
annotation per diagnostic, at the diagnostic's own severity:

```console
::error file=AGENTS.md,line=4,title=missing-script%3A bootstrap::Script "bootstrap" is not defined in the relevant package.json
::warning file=AGENTS.md,line=14,title=missing-path%3A scripts/setup-db.sh::Referenced path "scripts/setup-db.sh" does not exist
```

The annotation level reflects the diagnostic's severity, never
`--fail-on`: a warning stays `::warning` even under `--fail-on warn`,
and the exit code alone decides whether the job goes red — exactly as
with the other formats. A clean run prints a single
`::notice title=drift-linter::drift-linter: OK (…)` so a green step is
visibly green. Diagnostic text quotes untrusted rule-file content, so
everything is escaped per the workflow-commands spec (`%`, CR and LF
in the message; additionally `:` and `,` in property values): a
crafted path or message cannot inject a newline to forge a second
workflow command, nor truncate the property list.

GitHub displays at most **10 error and 10 warning annotations per
step** (the limit GitHub documents for Actions annotations) and
silently drops the rest, so `--github` caps itself at 10 per severity
and folds any remainder into one trailing summary, e.g.
`::notice title=drift-linter::drift-linter: 3 error annotation(s) not
shown — …; run with --json or --sarif for the full list`. Nothing is
silently lost, but the cap is a display limit, not a report: for a
repo with more than a handful of problems, `--json` / `--sarif` (or
baseline mode to ratchet the known ones away) is the full picture.
The per-step budget is shared with any other tool annotating in the
same step, so give drift-linter its own step to get all 10 + 10. It
composes with the baseline and changed-only / `--since` modes (only
reported diagnostics are annotated) and is mutually exclusive with
`--json` / `--sarif` / `--junit` / `--codequality`; `--fix` / `--update-baseline` refuse
it like the other machine formats. Library:
`formatGithubAnnotations(result, { maxPerSeverity })`.

### JUnit XML for GitLab / Jenkins / Azure DevOps

SARIF only reaches GitHub code scanning; `--junit` prints a JUnit XML
report to stdout for the test-report ecosystems. One `<testcase>` per
diagnostic (`classname` = rule file, `name` = `rule: reference` — no
line number, so CI history attribution survives edits that move a
problem; the line is in the failure body; identical diagnostics get a
` (#n)` suffix). A clean run emits one passing testcase. Diagnostics
at or above `--fail-on` are `<failure/>`; warnings below the threshold
are `<skipped/>` with the full diagnostic in `system-out`, so a CI
judging by the XML agrees with the exit code instead of turning red
on warnings the CLI tolerated. It composes with the baseline and
changed-only modes (only reported diagnostics appear) and is mutually
exclusive with `--json` / `--sarif` / `--github` / `--codequality`.
Library: `formatJunit(result,
{ failOn })`.

GitLab (`.gitlab-ci.yml`):

```yaml
drift-linter:
  script:
    - npx drift-linter . --junit > drift-junit.xml
  artifacts:
    when: always
    reports:
      junit: drift-junit.xml
```

Jenkins (declarative pipeline):

```groovy
stage('drift-linter') {
  steps {
    sh 'npx drift-linter . --junit > drift-junit.xml || true'
  }
  post {
    always { junit 'drift-junit.xml' }
  }
}
```

Azure DevOps: run with `--junit > drift-junit.xml`, then publish with
`PublishTestResults@2` (`testResultsFormat: JUnit`). Note the shell
redirect still receives the report when drift fails the step (exit 1);
use `when: always` / `post { always }` / `condition: always()` so the
report is published on failure too — that is when you need it.

### GitLab Code Quality (`--codequality`)

`--junit` reaches GitLab as a *test* report; `--codequality` prints the
[Code Quality report](https://docs.gitlab.com/ci/testing/code_quality/)
GitLab ingests natively, so drift appears in the merge request widget
and is tracked across pipelines as new vs pre-existing — the GitLab
counterpart to `--github` annotations. A JSON array, one object per
diagnostic, with only the fields GitLab processes (`description`,
`check_name`, `fingerprint`, `severity`, `location.path`,
`location.lines.begin`):

```json
[
  {
    "description": "Referenced path \"src/removed.ts\" does not exist",
    "check_name": "drift-linter/missing-path",
    "fingerprint": "40f2fd0a8a85fde3f5c3e03b7d45edae",
    "severity": "minor",
    "location": { "path": "AGENTS.md", "lines": { "begin": 2 } }
  }
]
```

Errors map to `major`, warnings to `minor` — never `critical` /
`blocker`, so a dead path in a rules file cannot outrank a security
finding in the same widget — and `--fail-on` never changes the level:
the exit code alone decides whether the job goes red, as with the
other formats. A clean run is an empty array (`[]`), which is what
GitLab expects for no findings. The `fingerprint` is an MD5 of
file + rule + reference + occurrence count (the baseline identity):
no line number, no message wording, so moving a paragraph does not
make GitLab report a known problem as new, while a second copy of
the same problem still gets its own fingerprint. `check_name` is
namespaced (`drift-linter/<rule>`) so it cannot collide with another
tool's check in a combined report, and the rename suggestion — which
has no field in GitLab's subset — is folded into `description`.
Run from the repository root so `location.path` matches files in the
MR diff. It composes with the baseline and changed-only modes (only
reported diagnostics appear) and is mutually exclusive with `--json`
/ `--sarif` / `--junit` / `--github`; `--fix` / `--update-baseline`
refuse it like the other machine formats. Library:
`formatGitlabCodeQuality(result)`.

```yaml
drift-linter:
  script:
    - npx drift-linter . --codequality > gl-code-quality-report.json
  artifacts:
    when: always
    reports:
      codequality: gl-code-quality-report.json
```

`when: always` matters for the same reason as JUnit: the report is
written even when drift fails the job (exit 1), and that is exactly
when the MR widget needs it.

## Validated on real repositories

**Top-100 scan (2026-12-31):** of the 100 most-starred GitHub
repositories, 54 carry an `AGENTS.md` (271 files total, 25 repos with
nested ones); 5 have a root→nested chain over Codex's default 32 KiB
instruction budget, 4 have at least one hard error (dead link / missing
script), and 22 lint completely clean. Full method, caveats and
per-repo table: [docs/agents-md-scan.md](./docs/agents-md-scan.md)
(reproduce with `node scripts/scan-agents.mjs --limit 100`).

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

**Second corpus round (2027-01-01):** 12 repositories *not* in the
tuning set — biome, oxc, prisma, supabase, ruff, deno, bun, TypeScript,
angular, rails, home-assistant, duckdb — 71 rule files, every diagnostic
manually adjudicated. Before fixes: 116 diagnostics, 5 errors (all five
false positives: `pnpm run -F docs …` read as a script named `docs`,
`pnpm t` read as a script named `t`, `pnpm bazel` missing its
dependency-binary alias). After: **76 diagnostics, 0 errors**, no new
diagnostics; the remainder is 14 budget warnings and 62 `missing-path`
warnings (other repos' paths cited as porting sources, generated /
not-checked-in files, and a few plausible true drifts like bun's
`src/shell/` → `src/runtime/shell`). Method, per-repo table,
adjudication and regression excerpts: [`test/corpus/`](./test/corpus/README.md).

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

Drift Linter deliberately does **not** score clarity or structure
(the token *budget* rule is arithmetic, not style judgement), does not
call an LLM, does not check external HTTP links or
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
Checked. `turbo run build test`, `turbo build`, `turbo watch dev` and
`--filter` forms resolve against `turbo.json` tasks (`tasks`/`pipeline`,
including `pkg#task` keys) and the in-scope packages' scripts; an
unparseable (JSONC) turbo config disables flagging rather than guessing.
`nx run app:build`, `nx build app`, `nx run-many -t build,test` and
`nx affected --target=build` resolve against `project.json` targets,
`package.json` `nx.targets` and scripts, and `nx.json` `targetDefaults`;
when `nx.json` declares plugins, unlisted targets are never flagged
because plugins infer targets from config files. Unknown
filters/projects are never flagged either.

**What about `make test` in a non-JS repo?**
Checked too. `make build test`, `make -C packages/api test`,
`make -f Makefile.ci release` and `cd sub && make build` (code spans
and fences only — in prose "make test" is a verb phrase) resolve
against the Makefile GNU make would read (`GNUmakefile` before
`makefile` before `Makefile`): an untargeted reference checks every
Makefile on the ancestor chain from the rule file to the repo root,
`-C`/`cd` scope to exactly that directory, and `-f` names the file.
Literal `include`s are followed; `.PHONY` names, pattern rules
(`test-%:`), an existing file of the same name and implicit-rule
sources (`make prog` ← `prog.c`) all satisfy a reference. Never
flagged: file targets (`make app.o`, `make dist/app` — pattern and
implicit rules may build them), a directory with no Makefile at all
(it may be generated, e.g. by autotools), and Makefiles whose target
set cannot be enumerated statically (variable-expanded target lists,
`$(eval ...)`, glob/variable/missing `include`s).

**Why wasn't a missing export behind `export * from "some-package"` flagged?**
Because it cannot be decided offline: the package may well export it.
Relative `export * from "./impl"` chains *are* followed and checked;
external or unresolvable re-exports make the symbol unverifiable, and
unverifiable is never flagged. `#default` is still checked — `export *`
never re-exports the default.

**Is the token count exact?**
No — it is a documented estimate (CJK ≈ 1 token/char, everything else
~4 chars/token), good enough for a budget warning and never used for
billing-grade claims. The byte budget, by contrast, is exact: Codex's
limit is in UTF-8 bytes.

**We raised `project_doc_max_bytes`. Will it nag us?**
Set `"maxInstructionBytes"` in `.drift-linter.json` to the same value
(or `0` to disable the rule). Same for the token budget via
`"maxRuleFileTokens"`.

**Does it phone home?**
No. Zero runtime dependencies, no network calls, no telemetry — it
reads your repo and prints diagnostics. See [SECURITY.md](./SECURITY.md).

## Roadmap

- [x] Git-aware rename detection: suggest the replacement path for a dead
      reference, with a safe `--fix` for unambiguous 1:1 renames
- [x] `--changed-only` / `--since <ref>` and baseline mode for incremental adoption
- [x] Task-runner awareness (`turbo`, `nx`, `make` targets)
- [x] `pnpm-workspace.yaml` globs
- [x] Symbol-level checks (does `src/index.ts` still export `foo`?)
- [x] SARIF output for GitHub code scanning (`--sarif`)
- [x] JUnit XML output for GitLab/Jenkins/Azure DevOps test reports (`--junit`)
- [x] GitHub Actions workflow-command annotations for inline PR-diff comments (`--github`)
- [x] GitLab Code Quality report for merge-request findings (`--codequality`)

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Zero runtime dependencies and
false-positive regression tests are non-negotiable.

## License

MIT

