# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/).

## [1.1.0] - Unreleased (npm publish pending Trusted Publishing setup; npm latest is 1.0.0)

### Added

- Make target checks: `make build test` in a code span/fence is now a
  `missing-script` reference resolved against the Makefile GNU make
  would read (`GNUmakefile` > `makefile` > `Makefile`, first present
  only) — previously a renamed target in a non-JS repo linted clean
  while `make deploy` failed with "No rule to make target". Untargeted
  references check every Makefile on the ancestor chain from the rule
  file to the repo root; `make -C sub test` / `cd sub && make test`
  scope to exactly that directory (the root Makefile cannot mask sub
  drift) and `make -f Makefile.ci release` names the file. Flags
  (`-j4`, `-j 4`, combined booleans), variable assignments anywhere on
  the line (quoted values included) and multiple targets parse;
  `gmake` counts too. Precision guards, mirroring turbo/nx: prose
  "make test" is a verb phrase, not a command; file targets
  (`make app.o`) are skipped (pattern/implicit rules may build them);
  no Makefile in scope means no flag (it may be generated, e.g.
  autotools); literal `include`s are followed (cycle-safe) while
  glob/variable/missing includes, variable-expanded target lists
  (`$(TARGETS):`) and `$(eval ...)` make the file unverifiable and
  nothing is flagged. `.PHONY` names, pattern rules (`test-%:`), an
  existing same-name file and implicit-rule sources (`make prog` ←
  `prog.c`) satisfy a reference. Composes with baseline /
  changed-only (a Makefile edit touches missing targets) /
  `ignoreScripts` / severity config like other scripts. Library:
  references carry `runner: "make"` (and `makefile` for `-f`).

- GitLab Code Quality output (`--codequality`, printed to stdout like
  `--json` / `--sarif` / `--junit` / `--github`, mutually exclusive
  with all four): a JSON array in the Code Climate subset GitLab
  ingests via `artifacts: reports: codequality`, so drift shows in
  the merge request widget and is tracked across pipelines as new vs
  pre-existing — distinct from `--junit`, which GitLab renders as a
  test report with no per-finding tracking. Only the fields GitLab
  processes are emitted (`description`, `check_name`, `fingerprint`,
  `severity`, `location.path`, `location.lines.begin`); the rename
  suggestion, which has no field of its own, folds into
  `description`. Errors map to `major`, warnings to `minor` (never
  `critical`/`blocker`), and `--fail-on` never changes the level —
  the exit code alone fails the job, as with the other formats. A
  clean run is `[]`. The fingerprint is an MD5 of file + rule +
  reference + occurrence count (the baseline identity: no line
  number, no message wording), so moving a paragraph does not make
  GitLab report known drift as new while duplicate copies stay
  distinct; `check_name` is namespaced (`drift-linter/<rule>`) to
  avoid collisions in combined reports. Untrusted message text is
  length-capped (suggestion preserved) and lone surrogates/NUL are
  sanitised; paths are repo-relative with `/` separators and no
  `./`, and the CLI emits no BOM (the GitLab parser rejects one).
  Run from the repo root so `location.path` matches the MR diff.
  Composes with baseline / changed-only / `--since`; refused with
  `--fix` / `--update-baseline` / `init`. The composite Action's
  `format` input gains `codequality` for parity. Library:
  `formatGitlabCodeQuality(result)` and the
  `GitlabCodeQualityIssue` type.
- `init` scaffolding subcommand (`drift-linter init [repoPath]
  [--dry-run] [--force]`) to lower the adoption barrier from "tried it
  once" to "CI checks rule files on every PR": writes exactly two
  files — a minimal `.drift-linter.json` (the two most-tweaked keys,
  `exclude` and `severity`, at their empty defaults; no `_comment`
  field, since unknown config keys are errors, and no copied scalar
  defaults to freeze) and `.github/workflows/drift-linter.yml`
  (push + pull_request, the bundled Action with `format: github`
  inline annotations and `fail-on: error`, plus a commented `since`
  PR-mode line). The Action is pinned to `@main` because the
  `format`/`since` inputs are ahead of the v1.0.0 tag; the generated
  file documents the pin-to-tag alternative. Never silently
  overwrites: every target is classified before anything is written,
  so a differing existing file means zero writes, the conflicts
  listed, and exit 2 (`--force` overwrites); already-identical files
  (BOM/CRLF-insensitive) report `unchanged` and exit 0. `--dry-run`
  prints both paths with full contents and writes nothing; conflicts
  are reported in the preview but do not fail it (a preview is not a
  check). A directory blocking a target path is refused even with
  `--force`. Output lists the rule files detected in the repo (or a
  hint when there are none yet) and points at the documented config
  keys. Lint/compile flags combined with `init` are refused (exit 2),
  never ignored; `--dry-run` outside `init` likewise. Note `init` is
  now a subcommand: lint a directory literally named `init` as
  `./init`. Library: `buildInitFiles()` (pure plan generation) and
  the `InitFile` type; the CLI owns the filesystem.
- GitHub Actions annotation output (`--github`, printed to stdout
  like `--json` / `--sarif` / `--junit`, mutually exclusive with all
  three): one workflow-command annotation per diagnostic
  (`::error` / `::warning` with `file=`, `line=` and a
  `title=<rule>: <reference>`), so drift shows inline on the PR diff
  without a SARIF upload to code scanning or the permissions it
  needs. The annotation level is the diagnostic's own severity, never
  `--fail-on` — the exit code alone decides whether the job goes
  red, as with the other formats; a clean run emits a single
  `::notice` confirming no drift. Untrusted diagnostic text is
  escaped per the workflow-commands spec (`%` / CR / LF in the
  message, plus `:` / `,` in property values), so a crafted path or
  message cannot inject a newline to forge a second workflow command
  or truncate the property list. GitHub displays at most 10 error
  and 10 warning annotations per step and silently drops the rest,
  so output caps at 10 per severity and folds the remainder into one
  trailing `::notice` summary pointing at `--json` / `--sarif` for
  the full list — nothing is silently lost. Composes with baseline /
  changed-only / `--since`; refused with `--fix` /
  `--update-baseline`. The composite Action's `format` input gains
  `github`. Library: `formatGithubAnnotations(result,
  { maxPerSeverity })`, plus `GITHUB_ANNOTATION_LIMIT_PER_SEVERITY`.
- JUnit XML output (`--junit`, printed to stdout like `--json` /
  `--sarif`, mutually exclusive with both): one `<testcase>` per
  diagnostic for GitLab / Jenkins / Azure DevOps test reports, which
  SARIF (GitHub code scanning only) does not reach. `classname` is the
  rule file and `name` is `rule: reference` with no line number, so CI
  history attribution survives edits that move a problem (identical
  diagnostics get a ` (#n)` occurrence suffix; the line lives in the
  failure body). A clean run emits a single passing testcase.
  `--fail-on` semantics are shared with the exit code: diagnostics at
  or above the threshold are `<failure/>`, warnings below it are
  `<skipped/>` with the full diagnostic in `system-out`, so the XML
  never turns CI red when the CLI exits 0. XML-unsafe text is escaped
  and sanitised (XML 1.0-illegal controls, lone surrogates and
  FFFE/FFFF replaced, no CDATA, attributes single-line and
  length-capped without splitting surrogate pairs); counts are
  derived from the emitted testcases. Composes with baseline /
  changed-only; refused with `--fix` / `--update-baseline`. The
  composite Action's `format` input gains `junit`. Library:
  `formatJunit(result, { failOn })`.
- Symbol-level checks: a `path#symbol` reference in a code span, link
  or `@import` (`src/index.ts#createAgent`, `#default` for the default
  export) is verified against the file's actual exports — new
  `missing-symbol` rule, error by default (opt-in syntax), with a
  closest-export suggestion when one is obvious. The scan is
  hand-written and zero-dependency (comments, strings, template
  literals and regexes masked; declarations, export lists/aliases,
  re-exports, type exports, destructuring and CommonJS shapes read
  statically). Relative `export * from` chains are followed (cycles
  included; the default is never re-exported); external/unresolvable
  re-exports and dynamic export sets (`module.exports = value`,
  `export = foo`) are unverifiable and never flagged. Resolution
  mirrors the path rules (exact, then extensionless / directory-index /
  compiled-name variants, then exists-somewhere suffix for code spans;
  links stay strict). A missing file yields only the usual
  `missing-path`/`dead-link` (reference keeps the symbol, rename
  suggestion included) and `--fix` never rewrites symbol references.
  Only JS/TS (or extensionless) targets are supported: a symbol
  reference into another language's source (`main.py#run`) fails
  closed with an explicit diagnostic, while Markdown anchors, data
  pointers (`package.json#scripts`) and `#L10` line anchors keep their
  previous meaning. Baseline identity includes the symbol,
  `--changed-only` reacts to edits of the referenced file, and SARIF
  carries the rule id plus a `symbol` property. References without a
  symbol produce byte-identical output. Library: `extractExports`,
  `parsePathRef`.
- Git-aware rename detection + safe `--fix`: a dead reference now names
  where the file went when that is unambiguous — git-recorded renames
  (chains resolved, newest rename of a recreated path wins, unanimous
  directory renames carry their files; collected by the CLI only when a
  dead path exists, newest 1000 commits, degrading silently outside git)
  carry `suggestion`/`suggestionSource`/`fix` in JSON and SARIF
  properties. `--fix` rewrites only git-confirmed 1:1 renames, only on
  the diagnostic's line, only whole-path occurrences, refuses symlinked
  rule files and stale results, then re-lints. Heuristic tiers — a
  unique same-basename file ("moved?") and a same-directory same-stem
  file (`widget.js` cited, `widget.ts` on disk) — suggest but never
  auto-fix; ambiguity, generic basenames and deleted rename targets
  stay silent. Library: `lintRepo(root, { renames })`,
  `parseGitRenames`, `applyFixes`.

- Changed-only mode for incremental adoption: `--changed-only` reports
  only drift the current change could have caused (rule file changed,
  referenced path deleted/renamed — renames contribute both sides,
  script manifest changed for `missing-script`, or `.drift-linter.json`
  changed); `--since <ref>` compares `<ref>...HEAD` plus the working
  tree for PR CI. Pre-existing drift is hidden but counted, in text and
  as `changedOnly: {changedFiles, hidden}` in JSON; it composes with
  the baseline ratchet and refuses to combine with `--update-baseline`.
  The composite Action gains a `since` input. Library:
  `applyChangedOnly`.

- Baseline ratchet for adopting on a repo that already has drift:
  `drift-linter --update-baseline` records today's diagnostics in
  `.drift-baseline.json` (identity = file + rule + reference + count;
  line numbers and message wording excluded, so moving a paragraph
  does not resurrect debt). Later runs auto-load it: known drift is
  suppressed and only NEW drift fails CI, a duplicate beyond the
  baselined count surfaces, and entries fixed since recording are
  reported as stale so the baseline only shrinks. `--baseline <path>`
  relocates it, `--no-baseline` ignores it; JSON output gains a
  `baseline: {suppressed, stale}` summary and SARIF contains only new
  diagnostics. Library: `buildBaseline` / `parseBaseline` /
  `serializeBaseline` / `applyBaseline`.

- `pnpm-workspace.yaml` awareness: when `packages:` globs are declared
  (block or flow style, `*`/`**`/`?`, `{a,b}` braces, `!` negations),
  only matching directories plus the root count as workspace members —
  a script that exists only in a non-member `examples/` app no longer
  masks a missing script in `pnpm -r run …` / `--filter` references.
  No `packages:` key or unmodelled glob syntax fails open (every
  package counts), never a false positive.

- Task-runner awareness: `turbo run build test` / `turbo build` /
  `turbo watch dev` (with `--filter`, pass-through `--` args excluded)
  resolve against `turbo.json` tasks and in-scope package scripts;
  `nx run app:build`, `nx build app`, `nx run-many -t …` and
  `nx affected --target=…` resolve against `project.json` targets,
  `package.json` `nx.targets`/scripts and `nx.json` `targetDefaults`.
  Unknown tasks/targets are `missing-script` errors; unparseable turbo
  config, Nx plugin-inferred targets and unknown filters/projects are
  never flagged. `npx turbo …` / `pnpm exec nx …` wrappers are seen
  through.

- Objective structural rules (all `warn` by default, so zero-config
  adoption never turns CI red): `oversized-instructions` (AGENTS.md
  chain over Codex's default 32 KiB `project_doc_max_bytes` budget —
  tail truncation / dropped nested files; reported once where the
  chain first crosses, `AGENTS.override.md` wins its directory),
  `token-budget` (~4,000 estimated tokens per rule file, documented
  estimator), `shadowed-rule-file` (AGENTS.md shadowed by a sibling
  override), `conflicting-directive` (nested vs ancestor package-manager
  slot and exact-token polarity reversals — two-line, no semantics),
  `duplicate-instructions` (verbatim ancestor copies burning budget
  twice). Config: `maxInstructionBytes`, `maxRuleFileTokens` (`0`
  disables).
- `--sarif` output (SARIF 2.1.0, stable rule ids, error/warning levels,
  partial fingerprints) for GitHub code scanning; `formatSarif()`
  exported. The composite Action gains a `format` input
  (`text` | `json` | `sarif`).
- `SECURITY.md`: no-telemetry / no-network / zero-dependency statement.
  README slogan: "Stop your AGENTS.md from lying to your coding agents".
- `scripts/scan-agents.mjs`: reproducible skeleton scan of popular
  repositories' rule files via the GitHub API (see
  `docs/agents-md-scan.md` for the first run's report).
- `npm run demo`: reproduces the README/example output and a compile
  round-trip from `examples/` (run in CI). README comparison table now
  covers link checkers, rule-sync tools and hand-written CI scripts,
  including where they are stronger (external links/anchors).
- `npm run bench`: synthetic 1k/10k-file lint benchmark. `package.json`
  reads are cached within a lint run instead of re-parsed per reference.

### Fixed

- Explicit `run` commands in plain prose are checked wherever they
  sit in the sentence: "before merging, run npm run deploy", a bullet
  or numbered item without backticks (`- npm run deploy`), a
  blockquote or heading. Only a command at the very start of a line
  was parsed before, so a renamed script documented in ordinary
  sentences linted clean while the same command backticked was an
  error. Run-less prose stays unchecked ("yarn is great", "turbo
  build is fast"), yarn-workspace noun phrases ("the yarn workspace
  web package") and mechanism words ("npm run scripts are defined
  in…") are not references, a mid-sentence `turbo run build before
  merging` names only the first task, and sentence-final punctuation
  is no longer read as part of the script name (`deploy.`, not a
  script named `deploy.` — the pnpm/turbo `--filter pkg...` selector
  keeps its dots).
- Rule files in subdirectories of the recursive rules directories are
  discovered: `.cursor/rules/frontend/components.mdc`,
  `.claude/rules/frontend/react.md` and
  `.github/instructions/e2e/checkout.instructions.md` are all loaded
  by their vendors (subfolders are the documented way to organise
  rules by area), but discovery required the rules directory to be
  the file's immediate parent, so those files were never checked and
  drift documented only there linted clean. The flat-only vendors
  (`.windsurf/rules/`, `.continue/rules/`, `.clinerules/`) stay flat.
- Shell prompt prefixes are no longer a blind spot: `$ pnpm run build`
  in a fenced block or code span extracted nothing at all, so a renamed
  script documented in transcript style linted clean (likewise
  `$ make test` and `$ cd packages/web`, whose directory scope was lost
  with it). The `$ ` prompt is stripped in code contexts only — in
  prose a `$` is money, not a prompt — and `$VAR` expansions are
  untouched.
- `export type * from "./types"` and `export type * as ns from
  "./types"` (TypeScript >= 5.0) are now read as the star re-exports
  they are. They previously parsed as a nameless `type` declaration —
  an empty but decidable export set — so every `path#symbol`
  reference to a symbol behind such a barrel file was a false
  `missing-symbol` error. `export type{Foo}` (no space before the
  brace) is recognised too.
- JSON files with a UTF-8 BOM now parse. Windows editors and
  PowerShell 5.1 write BOM-prefixed JSON by default and npm strips the
  BOM from `package.json`, but `JSON.parse` throws on it: a BOM
  `.drift-linter.json` crashed the whole lint as "invalid JSON", a BOM
  nested `package.json` read as "no package here" and manufactured
  false `missing-script` errors for that package's own scripts (a BOM
  root `package.json` silently left its scripts unchecked), and a BOM
  baseline file was a hard error. All JSON the linter reads — config,
  `package.json`, `turbo.json`, `project.json`, `nx.json`, baseline —
  now strips one leading BOM before parsing, like rule files already
  did.
- Markdown link extraction now parses inline links instead of matching
  the first `](` on the line. Escaped syntax is literal text —
  `\[not a link](docs/missing.md)` was a false `dead-link` error —
  while escapes inside a real link resolve (`[text\]more](docs/x.md)`
  and `[guide](docs/my\_file.md)` were previously unchecked, as was
  `\![alt](docs/x.md)`, a link rather than an image). A badge's outer
  link is now the reference checked: `[![CI](badge.svg)](docs/gone.md)`
  previously extracted nothing when the badge image was a URL (a dead
  outer link linted clean) and extracted the image itself when it was
  a local path (flagging an asset that is deliberately not checked).
  Plain nested brackets in link text (`[see [inner] docs](dest)`) now
  resolve to the outer destination; a nested inline link still wins
  over its outer brackets. Link syntax inside a title, and
  unterminated or junk-titled `(...)` tails, no longer produce
  references. Reference-style definitions resolve escapes in label and
  destination the same way. Known limit: shortcut/reference links
  nested in link text are not resolved, so the outer destination is
  checked even if the inner label is defined elsewhere.
- Package-manager flag values are no longer read as the subcommand.
  Documented value-taking flags now consume their value, before the
  subcommand and after `run`: `pnpm --reporter silent run build` and
  `pnpm --use-node-version 20 run build` previously reported false
  `missing-script` errors for "silent"/"20" while the real script went
  unchecked, `yarn --modules-folder node_modules build` flagged
  "node_modules", and `npm --loglevel silent run build` /
  `bun --env-file .env.local run build` extracted nothing, so a renamed
  script linted clean. Boolean flags (`--silent`, `--ignore-scripts`)
  still consume nothing; an unlisted value flag keeps the old
  skip-without-consuming behaviour rather than guessing. Same loop:
  pnpm's `-w` is the boolean `--workspace-root`, not npm's
  `--workspace <name>` — `pnpm -w run build` used to target a package
  named "run", making the reference unresolvable and silently
  unchecked; it now resolves in the default (root-including) scope,
  which can still miss drift when a nested rule file documents
  `pnpm -w run x` and only the nested package defines `x`.
  `pnpm --filter-prod <pkg> run x` (both space and `=` forms) now
  selects that package like `--filter`, instead of extracting nothing
  or falling back to the root and masking a deleted script. Bun's
  `-r`/`--preload <module>` is a value flag, not pnpm's recursive
  flag.
- Package-manager builtin names are now distinguished by form. The
  explicit form names a script even when it collides with a builtin —
  `bun run build`, `bun run test`, `npm run ci`, `pnpm run install`
  were previously extracted as nothing at all, so renaming those
  scripts linted clean. Conversely, run-less builtins missing from
  the table were false `missing-script` errors: pnpm aliases and
  commands (`pnpm i`, `pnpm rm`, `pnpm up`, `pnpm rebuild`,
  `pnpm prune`, `pnpm dedupe`, `pnpm patch`, `pnpm view`, ...) and
  yarn classic/berry commands (`yarn dedupe`, `yarn explain`,
  `yarn constraints`, `yarn rebuild`, `yarn stage`, ...) now resolve
  as the builtins they are. Targeted forms keep the distinction
  (`yarn workspace @acme/web install` is a builtin;
  `yarn workspace @acme/web run install` is that package's script).
- Second real-repository corpus round (2027-01-01): 12 repositories
  outside the v1.0.0 tuning set (biome, oxc, prisma, supabase, ruff,
  deno, bun, TypeScript, angular, rails, home-assistant, duckdb; 71
  rule files, skeleton scan via the GitHub API, every diagnostic
  adjudicated by hand): 116 diagnostics / 5 errors before, 76 / 0
  after, no new diagnostics. All five errors were false positives:
  selector flags after `run` (`pnpm run -F docs test:local:unwatch`,
  supabase) now target that package instead of reading `docs` as the
  script; `pnpm t`/`tst` and `npm t`/`tst` resolve to the `test`
  script they alias (oxc; explicit `pnpm run t` stays literal);
  `@bazel/bazelisk` joins the dependency-binary aliases (`pnpm bazel`,
  angular). Warnings fixed: `conflicting-directive` no longer reads
  `bun:test` or `` `bun test` `` as package-manager slots, and polarity
  words only govern tokens they reach in the same clause (bun's
  `` `Drop` ``); bare single-segment references (`width.toml`,
  `pass/`) are satisfied by fixture/generated copies while
  multi-segment source references still cannot be masked by them, and
  the path index descends into generated-named dirs (oxc's
  `tasks/coverage/misc/pass/`) marking contents weak instead of
  skipping `coverage` wholesale; `compile_commands.json`,
  `generated.*`, cargo `target/` segments and `foo` placeholder names
  are never flagged; anti-examples ("NOT `spec/`"), repo slugs
  ("`supabase/troubleshooting` repo") and branch prefixes
  ("Branch names must start with `claude/`") are not path references.
  Remaining 76 are 14 budget warnings and 62 `missing-path` warnings
  (external-repo paths, generated/not-checked-in files, a few
  plausible true drifts). Excerpts with provenance live in
  `test/corpus/` (see its README for method, per-repo numbers and
  adjudication), locked by `test/corpus.test.ts` including negative
  cases that must still flag.
- Documentation truthfulness audit: README now states up front that npm
  latest is 1.0.0 and the 1.1.0 features it describes are unreleased;
  the rule table gains the missing `unreadable-file` row and the exact
  `duplicate-instructions` threshold (≥5 lines and ≥400 bytes); the
  rule-file discovery lists in README and `--help` now match the code
  (`AGENTS.override.md`, `CLAUDE.local.md`, `.cursor/rules/*.md`,
  `.clinerules/*.md`, legacy dotfiles); SECURITY.md no longer claims
  `--compile` is the only writing mode (`--fix` and
  `--update-baseline` write too, and the CLI runs local read-only
  `git`); CONTRIBUTING/examples test-file and repo-count claims fixed.

- HTML comments are retired text: commented-out links, paths, scripts and
  directives (inline or multi-line, fences inside the comment included) are
  no longer reported as drift or as `conflicting-directive` conflicts.
  References after the comment closes are still checked, the abrupt
  closings `<!-->` / `<!--->` / `--!>` do not swallow the rest of the file,
  comment markers inside a code span stay literal, and a `drift-ignore`
  marker buried in a multi-line comment no longer suppresses a real line.
- Markdown link/image syntax quoted in a code span
  (`` `[guide](docs/example.md)` ``, `` `<a href="docs/example.md">` ``,
  `` `@docs/example.md` ``) is an example of the syntax, not a reference;
  it was previously reported as a dead link (and a mangled missing path).
  Bracketed real paths (`app/[slug]/page.tsx`) and real links with
  code-span labels stay checked.
- Non-ASCII paths (`docs/指南.md`, `docs/café.md`) are now checked like
  any other reference instead of being silently skipped as placeholders;
  only symbol/format characters (`worker-♫/`, emoji, zero-width) and
  ellipsis placeholders (`src/…/`) are still ignored. References are
  NFC-normalised and NFD-stored files (macOS-created) still match on
  byte-exact filesystems. `@文档/指南.md` imports resolve too.
- Tilde fences (`~~~`) and long fences (```` ```` ````) are recognised:
  paths quoted inside them are examples, not drift, and a short fence line
  inside a long fence no longer ends the block early. Scripts in tilde
  bash fences are still checked.
- `--filter=<pkg>` / `--workspace=<pkg>` / `--dir=<dir>` equals forms now
  target exactly that package/directory instead of falling back to
  root/workspace resolution, which could mask a deleted script.
- Markdown links with single-quoted or parenthesised titles, and
  reference-style link definitions (`[label]: docs/guide.md`), are now
  checked as `dead-link` (footnote definitions are not).
- False-positive regression corpus: a realistic clean monorepo (workspace
  commands, badges, mailto/anchor/site-absolute links, home/env paths,
  globs, diff fences, frontmatter, tables, reference links) must yield
  zero diagnostics. Per review conclusion, this project grows by
  false-positive regression coverage rather than new rules.
- Link destinations with balanced parentheses (`docs/file(1).md`),
  percent-encoding (`docs/Getting%20Started.md`), angle-bracket spaces
  (`<docs/my file.md>`) and HTML `<a href>` anchors are resolved correctly
  instead of being truncated or reported dead.
- BOM/CRLF rule files lint correctly, and `--compile` output is normalised
  so `--check` is stable across git autocrlf settings; a compile source
  name containing `-->` cannot break out of the generated header comment.
- `cd` persists across `;` and across lines inside a fenced block (shell
  semantics), so `cd packages/web` then `pnpm run build` on the next line
  resolves against that package; `yarn workspaces foreach -A run <script>`
  and pnpm `...pkg` / `pkg...` dependency-graph selectors resolve too.
- Glob-lite `**/*.md` now matches root-level `a.md` (zero directories) and
  `docs/**` matches `docs` itself, so ignore/exclude patterns stop
  silently missing root files.
- Linting a file path errors instead of silently reporting OK; one
  unreadable rule file becomes an `unreadable-file` diagnostic instead of
  aborting the whole run. `AGENTS.override.md` (Codex) is discovered.
- Double-backtick code spans (`` `src/x.ts` ``) are checked like
  single-backtick ones.

## [1.0.0] - 2026-12-31

First stable release. The rule semantics below are the v1 contract:
`dead-link` and targeted `missing-script` are strict; `missing-path` and
untargeted `missing-script` flag only what exists nowhere relevant, because
false positives get linters deleted from CI.

### Changed

- `missing-path` now means "exists nowhere in the repo": references resolve
  against a suffix index of the whole tree (rule files cite paths relative
  to the directory under discussion, e.g. `vs/workbench/browser/`, bare
  `interface.ts`), including extensionless-import (`./generate-url`) and
  compiled-name (`.js` → `.ts`) variants. Fixture/snapshot paths only
  satisfy references that point into fixtures.
- Untargeted script references fall back to workspace packages under the
  nearest package's subtree (package-level commands documented in root
  rules); a package's own rules are still not masked by siblings, and
  targeted commands (`--filter`, `cd <dir> &&`) stay strict.
- The GitHub Action builds from source at the pinned ref instead of running
  an npm package; the `version` input is removed (pin the action ref).
- `--version` reads `package.json` instead of a hardcoded copy.

### Fixed

False positives found by linting the real rule files of vercel/next.js,
microsoft/vscode, facebook/react, vercel/ai, sveltejs/svelte,
cloudflare/workers-sdk, anthropics/claude-code and astral-sh/uv
(83 rule files: 451 diagnostics → 47, errors 7 → 0):

- Run-less commands invoking dependency binaries (`pnpm tsx`, `pnpm tsc`)
  are no longer missing scripts; explicit `pnpm run <name>` still must be
  a script. `bun run file.ts` is a file, not a script.
- Links escaping the repo root (sibling checkouts) are skipped, unless the
  target exists inside the repo (one `../` too many).
- Extension-only tokens (`.spec.ts`), naming-convention examples
  (`kebab-case.ts`, `PascalCase.tsx`), `process.env`, ellipsis placeholders
  (`it/...` — previously mangled to `it/`), generated segments anywhere in
  a path (`packages/next/dist/`, `wrangler-dist/cli.js`), tool-generated
  hidden dirs (`.build/`, `.search-index/`), `*.generated.*` files,
  import specifiers / git refs / `owner/repo` tokens (`next/link`,
  `origin/main`, `actions/checkout`, the repo's own slug), and
  non-ASCII placeholder paths (`worker-♫/`).
- Symlinked rule files (`CLAUDE.md -> AGENTS.md`) are checked once, not
  reported twice.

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
