# drift-linter — agent rules

Zero-runtime-dependency TypeScript CLI. Node >= 20, ESM, `node:test`.

- Core logic lives in `src/index.ts`; argument parsing and exit codes in `src/cli.ts`.
- Tests are in `test/` (`drift.test.ts`, `baseline.test.ts`, `changed.test.ts`, `rename.test.ts`, `symbol.test.ts`, `make.test.ts`, `junit.test.ts`, `github.test.ts`, `codequality.test.ts`, `init.test.ts`, `corpus.test.ts` with real-repo excerpts in `test/corpus/`). Run them with `npm test` (builds first).
- Typecheck with `npm run typecheck`; build with `npm run build`.
- Config schema and defaults are defined in `src/index.ts` and documented in `README.md`.
- The intentionally drifted example under `examples/` is excluded via `.drift-linter.json`; do not "fix" it.
- Keep the zero-runtime-dependency rule: Node standard library only.
- Every false-positive fix needs a regression test; every new rule-file format needs a verified vendor filename.
