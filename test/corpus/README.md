# Real-repository corpus round (2027-01-01)

Second corpus round, after the v1.0.0 tuning set (vscode, next.js,
workers-sdk, react, ai, svelte, claude-code, uv) and the top-100 scan
(`docs/agents-md-scan.md`). This round deliberately picked repositories
that were **not** in the tuning set, across languages and rule-file
formats, and manually adjudicated every diagnostic.

## Method

Skeleton scan, same as `scripts/scan-agents.mjs`: recursive git tree via
the GitHub API (`gh`, read-only), real contents of rule files and
`package.json`/`turbo.json`/`nx.json`/`project.json`/
`pnpm-workspace.yaml` manifests, empty files for tree paths that could
satisfy a reference, then `lintRepo`. No code executed. Two caveats:

- Manifest contents were capped at 260 files per repo (rule files
  first, then shallowest manifests). Rule files were complete in every
  repo; the cap only truncated `package.json` lists in prisma (260 of
  322 rule+manifest files), deno (260/723) and bun (260/3838, mostly
  test-fixture manifests). A truncated manifest list can only cause
  false `missing-script` errors, and every error was adjudicated by
  hand against the upstream files.
- GitHub truncates recursive trees (bun, TypeScript); those were
  fetched per top-level subtree and merged, so tree counts below are
  complete (`treeTruncated: false` for all 12).
- Symlinked `CLAUDE.md -> AGENTS.md` files come back from the contents
  API as their 9–13 byte link target; they lint as near-empty files
  with no references, so they contribute no diagnostics either way.

## Results

71 rule files checked; **116 diagnostics before this round's fixes,
76 after; errors 5 → 0**, and no new diagnostics appeared.

| Repository | Ref | Tree files | Rule files | Diagnostics | Errors |
|---|---|---:|---:|---:|---:|
| biomejs/biome | main@e2e4c25 | 40,758 | 1 | 0 → 0 | 0 |
| oxc-project/oxc | main@1b8ffe7 | 19,049 | 22 | 35 → 15 | 2 → 0 |
| prisma/prisma (now prisma/orm) | main@14fb5bb | 16,431 | 3 | 0 → 0 | 0 |
| supabase/supabase | master@eebd1f8 | 18,750 | 9 | 6 → 3 | 2 → 0 |
| astral-sh/ruff | main@fc5a856 | 9,565 | 2 | 1 → 1 | 0 |
| denoland/deno | main@c47fc1c | 14,998 | 2 | 0 → 0 | 0 |
| oven-sh/bun | main@2d6f191 | 106,216 | 18 | 69 → 54 | 0 |
| microsoft/TypeScript | main@89f3317 | 70,189 | 1 | 1 → 1 | 0 |
| angular/angular | main@cc84d0d | 11,818 | 4 | 1 → 0 | 1 → 0 |
| rails/rails | main@9ba38c6 | 5,091 | 1 | 2 → 1 | 0 |
| home-assistant/core | dev@3ad9d2b | 32,200 | 3 | 0 → 0 | 0 |
| duckdb/duckdb | main@cab8beb | 20,126 | 5 | 1 → 1 | 0 |

## False positives found and fixed (40 diagnostics)

All five **errors** were false positives:

- `pnpm run -F docs test:local:unwatch` (supabase, ×2): selector flags
  after `run` were not parsed, so the package name `docs` was read as
  the script. Leading selector flags after `run` now target exactly
  that package, like the pre-`run` form.
- `pnpm t` / `pnpm t -u` (oxc, ×2): `t`/`tst` are documented
  pnpm/npm aliases for the `test` script, not scripts named `t`.
- `pnpm bazel test //target` (angular): `@bazel/bazelisk` ships a
  `bazel` binary; added to the dependency-binary alias table.

Warning false positives:

- `conflicting-directive` (bun, ×4): "Use `bun:test`" and "Never use
  `bun test`" were read as package-manager slots (a module specifier
  and a command, not a manager choice); and whole-line polarity made
  every backticked token on a line containing "must" *required*
  (`` `Drop` ``), contradicting the nested arena rule. Slots now
  require the bare/backticked-alone manager name, and polarity only
  governs tokens it reaches in the same clause.
- Bare fixture-case names (oxc, ×15): `width.toml`, `input.ts`,
  `exec.js`, `semi-false/` exist only under `fixtures/`, and fixture
  paths never satisfied references. A bare single-segment reference is
  shorthand for the file under discussion — often a fixture case — so
  weak (fixture/generated) paths now satisfy bare references and
  references pointing into weak dirs, while multi-segment source
  references still cannot be masked by fixtures or stale builds.
- `pass/` / `fail/` (oxc): the dirs live in `tasks/coverage/misc/`,
  and the path index skipped `coverage` wholesale. The index now
  descends into generated-named dirs (except `node_modules`/`.git`/
  `.venv`) and marks their contents weak.
- Generated/placeholder tokens (bun): `compile_commands.json`,
  `generated.d.ts`, `src/runtime/bake/generated.ts`,
  `tools/mordant/target`, `rust-target/plan.json`, `bun_no_foo.rs`,
  `no_foo_bar.rs` are generated output, cargo build dirs, or `foo`
  placeholder example names.
- Tokens that are not paths at all: "`test/` (NOT `spec/` …)"
  (rails, anti-example), "`supabase/troubleshooting` repo" (supabase,
  a slug whose owner is also a root dir), "Branch names must start
  with `claude/`" (bun, branch prefix).

Excerpts reproducing these live in the case directories next to this
file (each rule file carries a provenance header with repo, path, line
range and commit); `test/corpus.test.ts` lints them and locks the
behaviour, including negative cases that must still flag.

## Remaining 76, adjudicated

- **14 budget warnings** (11 `token-budget`, 3 `oversized-instructions`):
  arithmetic, true as measured. Bun's `src/format/CLAUDE.md` and
  `src/lint/CLAUDE.md` are each ~21.7k estimated tokens.
- **62 `missing-path` warnings**, the warn-by-design bucket:
  - *Plausible true drift*: bun `src/shell/` and `src/bake/` (now
    `src/runtime/shell`, `src/runtime/bake`; counted twice, AGENTS.md
    + CLAUDE.md copies), bun `src/deps/`, oxc
    `src/api/text_to_doc_api.rs` (no such file anywhere) and the
    imprecise shorthand `oxc_formatter/embed/css.rs` (actual:
    `crates/oxc_formatter/src/print/template/embed/css.rs`), rails
    `tools/release.rb`.
  - *Other repositories' paths* cited as porting sources: Prettier's
    `src/main/core.js`, `embed/html.js`, `handle-comments.js`,
    `front-matter/parse.js`, `print/tag.js`; oxc's formatter files
    cited from bun; react/compiler's `tasks/sprout`,
    `napi/transform-react`; WebKit's `Source/JavaScriptCore/...`,
    `aot/Sources*.txt`. Deliberately not exempted by possessive
    context ("Prettier's `x`"): the same shape cites own-repo modules
    ("the parser's `src/parser.ts`"), and masking those costs more
    than a warning.
  - *Generated / not checked in*: bun's AoT generated files
    (`aot_schema.rs`, `aot/...`, explicitly "none of it is checked
    in"), build records (`bun-image.txt`, `image.json`,
    `bootstrap.sh`, `output.json`, `timings.html`), supabase's
    generated `database-types.ts` and gitignored `sitemap.md`,
    TypeScript's `tsc/testdata/baselines/local` output dir. These are
    what `ignorePaths` / `drift-ignore` are for; only the universally
    recognisable shapes (above) are exempted in code.
  - *Machine/example dirs*: bun's Homebrew `opt/` symlink mention.
