# Examples

Two copies of the same small repo. `drifted-repo/` has agent rules that no
longer match reality; `fixed-repo/` is the same repo after fixing the drift.
(The drifted copy is excluded from this project's own lint via
`.drift-linter.json` — it is supposed to fail.)

From a clone, `npm run demo` runs both repos below plus a compile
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
