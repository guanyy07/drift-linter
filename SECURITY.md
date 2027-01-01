# Security — drift-linter

## No telemetry, no network

Drift Linter makes **zero network calls** and collects **zero
telemetry**. It has zero runtime dependencies (Node standard library
only). Linting reads rule files, `package.json` files and the repo tree
from disk and prints diagnostics; `--json` / `--sarif` / `--junit` print to stdout.
Modes that write files, each only where you point them: `--compile`
(to the `--out` directory; refuses to overwrite differing files without
`--force`), `--fix` (rewrites git-confirmed renamed references in rule
files, on the diagnostic's line only), and `--update-baseline` (the
baseline file). For `--changed-only` / `--since` and rename suggestions
the CLI runs your local `git` (read-only `diff` / `log` / `ls-files`);
the library itself never shells out.

Consequences worth stating plainly:

- Your rule files and repo layout never leave the machine / CI runner.
- SARIF / JUnit output contains file paths, line numbers, rule ids and the
  diagnostic messages (which quote the referenced path/script names) —
  review it like any other CI artifact before uploading it to code
  scanning on a private repo.
- The GitHub Action builds from source at the pinned ref
  (`npm ci --ignore-scripts` + `tsc`); it requests no permissions
  beyond what your workflow grants the job.

## Untrusted repositories

Linting a hostile repo is a supported use (e.g. in CI on a PR): rule
files are parsed as text, never executed; symlinked directories are not
followed into the path index and symlink cycles are guarded; a single
unreadable rule file degrades to a diagnostic instead of aborting the
run. `--compile` output headers sanitise the source filename so it
cannot break out of the generated comment.

## Reporting

Open a GitHub issue on guanyy07/drift-linter. For anything you consider
sensitive, say so in the title and keep exploit detail out of the first
message; a maintainer will arrange a private channel.
