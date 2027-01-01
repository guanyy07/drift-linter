# Examples

Three small repos. `drifted-repo/` has agent rules that no longer match
reality; `fixed-repo/` is the same repo after fixing the drift;
`structural-repo/` shows nested conflicts and instruction budgets.
(The examples are excluded from this project's own lint via
`.drift-linter.json` — the drifted copy is supposed to fail.)

From a clone, `npm run demo` runs all three repos below plus a compile
round-trip and checks the exit codes (CI runs it too).

## The drift

`drifted-repo/AGENTS.md` tells the agent to:

- run `npm run bootstrap` — no such script (setup is plain `npm ci`);
- run `npm run test:unit` — the script was renamed to `test`;
- use `scripts/setup-db.sh` and `docs/architecture.md` — both were deleted.

```console
$ drift-linter examples/drifted-repo
AGENTS.md:4  error  missing-script  Script "bootstrap" is not defined in the relevant package.json
AGENTS.md:10  error  missing-script  Script "test:unit" is not defined in the relevant package.json
AGENTS.md:14  warn  missing-path  Referenced path "scripts/setup-db.sh" does not exist
AGENTS.md:15  warn  missing-path  Referenced path "docs/architecture.md" does not exist

4 problem(s) in 1 rule file(s)
$ echo $?
1
```

Note what is *not* flagged: `config/local.json` (a machine-local copy
target), `src/agents/` and `config/local.example.json` (they exist), and
`npm run dev` / `npm run lint` (defined in `package.json`).

## The fix

`fixed-repo/` corrects the two commands in `AGENTS.md` (`npm ci`, `npm test`)
and restores `scripts/setup-db.sh` and `docs/architecture.md` — fixing drift
sometimes means fixing the rules, sometimes the repo:

```console
$ drift-linter examples/fixed-repo
drift-linter: OK (1 rule file(s) checked, no drift)
```

## Structural drift (nested conflicts + budgets)

`structural-repo/` has a root `AGENTS.md` ("use pnpm, never run
`npm test`") and a nested `pkg/AGENTS.md` that says the opposite, plus
deliberately tiny budgets in its `.drift-linter.json`
(`maxInstructionBytes: 150`, `maxRuleFileTokens: 20` — the real defaults
are 32768 and 4000) so the example stays small:

```console
$ drift-linter examples/structural-repo
AGENTS.md:1  warn  token-budget  Rule file is ~27 estimated tokens (budget 20): it is paid on every agent turn. Trim it, or raise maxRuleFileTokens if the cost is deliberate
pkg/AGENTS.md:1  warn  oversized-instructions  AGENTS.md chain (AGENTS.md + pkg/AGENTS.md) is 185 bytes, over the 150-byte instruction budget (Codex default project_doc_max_bytes is 32768): past the budget the tail is truncated and deeper files can be dropped entirely. Trim, move detail into nested files, or raise project_doc_max_bytes (and maxInstructionBytes here to match)
pkg/AGENTS.md:3  warn  conflicting-directive  Package manager conflict: this file says use npm, but AGENTS.md:3 says use pnpm. The nested file wins for its subtree — if that override is intentional, suppress with <!-- drift-ignore -->
pkg/AGENTS.md:3  warn  conflicting-directive  Directive conflict: this file requires `npm test`, but AGENTS.md:3 forbids it. The nested file wins for its subtree — if that override is intentional, suppress with <!-- drift-ignore -->

4 problem(s) in 2 rule file(s)
$ echo $?
0
```

Warnings only: structural rules never fail CI until you pass
`--fail-on warn` or promote them in config.
