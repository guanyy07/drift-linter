#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPILE_TARGETS, ConfigError, applyBaseline, applyChangedOnly, applyFixes, buildBaseline,
  buildInitFiles, compileRules, findRuleFiles, formatGithubAnnotations,
  formatGitlabCodeQuality, formatJunit,
  formatSarif, formatText, lintRepo, loadConfig, normalizeContent,
  parseBaseline, parseGitRenames,
  serializeBaseline, type DriftConfig, type InitFile,
} from "./index.js";

// Single source of truth: package.json (a hardcoded copy would itself drift).
const VERSION = (JSON.parse(readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8")) as { version: string }).version;
const HELP = `drift-linter ${VERSION} — Stop your AGENTS.md from lying to your coding agents

Usage:
  drift-linter [repoPath] [options]        Lint rule files (default repoPath: .)
  drift-linter init [repoPath] [options]   Scaffold .drift-linter.json and a
                                           GitHub Actions workflow (default
                                           repoPath: .); never overwrites a
                                           differing file without --force
  drift-linter --compile <source.md> [options]
                                           Compile one source file to every agent format

Lint options:
  --json                  Print diagnostics as JSON
  --sarif                 Print SARIF 2.1.0 (GitHub code scanning)
  --junit                 Print JUnit XML (GitLab/Jenkins/Azure DevOps test
                          reports); warnings below --fail-on are <skipped/>,
                          so the XML agrees with the exit code
  --github                Print GitHub Actions workflow-command annotations
                          (::error/::warning) for inline PR-diff comments
                          without a SARIF upload; at most 10 per severity
                          (GitHub's per-step display limit), the rest are
                          counted in a trailing ::notice summary
  --codequality           Print a GitLab Code Quality report (JSON array for
                          artifacts: reports: codequality; findings in the
                          merge request widget, tracked by fingerprint).
                          Run from the repo root so location paths match
  --fail-on error|warn    Exit 1 on warnings too (default: error)
  --config <path>         Config file (default: <repoPath>/.drift-linter.json)
  --baseline <path>       Baseline file (default: <repoPath>/.drift-baseline.json
                          when present): known drift is suppressed, only NEW
                          drift fails; fixed entries are reported as stale
  --update-baseline       Record current drift as the baseline (and prune
                          stale entries), then exit 0
  --no-baseline           Ignore any baseline file
  --changed-only          Only report drift this change could have caused
                          (rule file, referenced path, or script manifest
                          changed vs HEAD, incl. staged/unstaged/untracked)
  --since <ref>           Like --changed-only, but the change is
                          <ref>...HEAD plus the working tree (PR mode)
  --fix                   Rewrite references git history proves were
                          renamed (unambiguous 1:1 renames only; heuristic
                          "moved?" suggestions are never auto-applied),
                          then re-lint and report what remains

Init options:
  --dry-run               Print the files init would write (paths and full
                          contents) and write nothing. Existing files that
                          differ are reported as conflicts but do not fail
                          the preview; a real run refuses them (exit 2)
  --force                 Overwrite existing files that differ. Without it,
                          init writes nothing at all when any target file
                          exists with different content (exit 2); files
                          already identical are reported unchanged

Compile options:
  --out <dir>             Output directory (default: .)
  --targets <list>        Comma-separated subset of: ${COMPILE_TARGETS.join(", ")}
  --force                 Overwrite existing files that differ
  --check                 Write nothing; exit 1 if outputs are missing or stale

General:
  -h, --help              Show this help
  -v, --version           Show version

Rule files checked: AGENTS.md, AGENTS.override.md, CLAUDE.md,
CLAUDE.local.md, GEMINI.md, CONVENTIONS.md,
.cursor/rules/**/*.mdc|**/*.md, .github/copilot-instructions.md,
.github/instructions/**/*.instructions.md, .windsurf/rules/*.md,
.continue/rules/*.md, .claude/rules/**/*.md, .cursorrules, .windsurfrules,
.clinerules, .clinerules/*.md (plus config ruleFiles).

Exit codes: 0 = no drift at/above --fail-on (or compile up to date, or
init written/previewed), 1 = drift found (or compile outputs stale),
2 = usage / config / IO error (or init refusing to overwrite).
Suppress one line with <!-- drift-ignore --> or the next line with
<!-- drift-ignore-next-line -->.
Symbol references: \`src/index.ts#foo\` in a rule file also checks that
the file still exports foo (#default for the default export; JS/TS only,
--fix never rewrites them).`;

class UsageError extends Error {}

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}
const VALUE_FLAGS = new Set(["--fail-on", "--config", "--compile", "--out", "--targets", "--baseline", "--since"]);
const BOOL_FLAGS = new Set(["--json", "--sarif", "--junit", "--github", "--codequality", "--force", "--check", "--dry-run", "--update-baseline", "--no-baseline", "--changed-only", "--fix", "--help", "-h", "--version", "-v"]);

function parseArgs(args: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (BOOL_FLAGS.has(a)) flags.set(a, true);
    else if (VALUE_FLAGS.has(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
      flags.set(a, v);
      i++;
    } else if (a.startsWith("-")) throw new UsageError(`unknown option: ${a}`);
    else positional.push(a);
  }
  return { positional, flags };
}

function compile(flags: Map<string, string | true>): number {
  const src = flags.get("--compile") as string;
  if (!existsSync(src)) throw new UsageError(`compile source not found: ${src}`);
  const outDir = resolve((flags.get("--out") as string | undefined) ?? ".");
  const targets = flags.has("--targets")
    ? (flags.get("--targets") as string).split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  let source: string;
  try { source = readFileSync(src, "utf8"); }
  catch (e) { throw new UsageError(`cannot read compile source ${src}: ${(e as Error).message}`); }
  const outputs = compileRules(source, { sourceName: basename(src), targets });
  const check = flags.has("--check");
  const force = flags.has("--force");
  const stale: string[] = [];
  const conflicts: string[] = [];
  const plan: Array<{ p: string; content: string }> = [];
  for (const [name, content] of Object.entries(outputs)) {
    const p = join(outDir, name);
    let existing: string | null = null;
    if (existsSync(p)) {
      try { existing = readFileSync(p, "utf8"); }
      catch (e) { throw new UsageError(`cannot read ${p}: ${(e as Error).message}`); }
    }
    if (existing === content) { console.log(`unchanged ${p}`); continue; }
    if (check) { stale.push(p); continue; }
    if (existing !== null && !force) { conflicts.push(p); continue; }
    plan.push({ p, content });
  }
  if (!conflicts.length) {
    for (const { p, content } of plan) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
      console.log(`wrote ${p}`);
    }
  }
  if (check && stale.length) {
    console.error(`drift-linter: ${stale.length} compiled file(s) missing or stale:`);
    for (const p of stale) console.error(`  ${p}`);
    console.error("Re-run with --compile <source> --force to regenerate.");
    return 1;
  }
  if (conflicts.length) {
    console.error(`drift-linter: refusing to overwrite ${conflicts.length} existing file(s) (use --force):`);
    for (const p of conflicts) console.error(`  ${p}`);
    return 2;
  }
  return 0;
}

type InitStatus = "missing" | "identical" | "conflict" | "blocked";
interface InitEntry {
  file: InitFile;
  abs: string;
  /** Path as addressed by the user: join(repoPathArg, repo-relative path). */
  display: string;
  status: InitStatus;
  /** Why writing is impossible even with --force (status "blocked"). */
  reason?: string;
}

/**
 * Classify every scaffold target before anything is written, so init is
 * all-or-nothing: a conflict or blocker anywhere means zero writes.
 * Content comparison ignores BOM/CRLF (a Windows checkout of the
 * scaffold is still the scaffold), matching compile's --check spirit.
 */
function planInit(root: string, rootArg: string): InitEntry[] {
  return buildInitFiles().map((file) => {
    const abs = join(root, file.path);
    const display = join(rootArg, file.path);
    const entry: InitEntry = { file, abs, display, status: "missing" };
    const segments = file.path.split("/").slice(0, -1);
    for (let i = 0; i < segments.length; i++) {
      const ancestor = join(root, ...segments.slice(0, i + 1));
      if (!existsSync(ancestor)) break;
      if (!statSync(ancestor).isDirectory()) {
        entry.status = "blocked";
        entry.reason = `${join(rootArg, ...segments.slice(0, i + 1))} exists and is not a directory`;
        return entry;
      }
    }
    if (!existsSync(abs)) return entry;
    if (statSync(abs).isDirectory()) {
      entry.status = "blocked";
      entry.reason = "path is a directory";
      return entry;
    }
    let existing: string;
    try { existing = readFileSync(abs, "utf8"); }
    catch (e) {
      entry.status = "blocked";
      entry.reason = `cannot read existing file: ${(e as Error).message}`;
      return entry;
    }
    entry.status = normalizeContent(existing) === file.content ? "identical" : "conflict";
    return entry;
  });
}

/** Tell the user what the scaffold will actually check once committed. */
function reportDetectedRuleFiles(root: string): void {
  // An existing (possibly invalid) config must not block init — it may
  // be exactly what --force is about to replace. Fall back to defaults.
  let config: DriftConfig = {};
  try { config = loadConfig(root); } catch { /* detection only */ }
  const files = findRuleFiles(root, config)
    .map((f) => relative(root, f).split(sep).join("/"));
  if (!files.length) {
    console.log("no rule files detected yet — add AGENTS.md (or CLAUDE.md, GEMINI.md, " +
      ".cursor/rules/*.mdc, ...) and drift-linter will check it; " +
      "until then the workflow passes with nothing to lint");
    return;
  }
  console.log(`detected ${files.length} rule file(s) drift-linter will check:`);
  for (const f of files.slice(0, 20)) console.log(`  ${f}`);
  if (files.length > 20) console.log(`  … and ${files.length - 20} more`);
}

function init(rest: string[], flags: Map<string, string | true>): number {
  const disallowed = [
    "--compile", "--json", "--sarif", "--junit", "--github", "--codequality", "--fail-on",
    "--config", "--baseline", "--update-baseline", "--no-baseline",
    "--changed-only", "--since", "--fix", "--check", "--out", "--targets",
  ].filter((f) => flags.has(f));
  if (disallowed.length)
    throw new UsageError(
      `init cannot combine with ${disallowed.join(", ")} ` +
      "(lint/compile options; init takes only [repoPath], --dry-run and --force)");
  if (rest.length > 1) throw new UsageError(`unexpected argument: ${rest[1]}`);
  const rootArg = rest[0] ?? ".";
  const root = resolve(rootArg);
  let rootStat;
  try { rootStat = statSync(root); }
  catch { throw new UsageError(`path does not exist: ${rootArg}`); }
  if (!rootStat.isDirectory())
    throw new UsageError(`init target is not a directory: ${rootArg}`);
  const dryRun = flags.has("--dry-run");
  const force = flags.has("--force");
  const plan = planInit(root, rootArg);
  const blocked = plan.filter((e) => e.status === "blocked");
  const conflicts = plan.filter((e) => e.status === "conflict");

  if (dryRun) {
    // A preview, not a check: conflicts/blockers are reported in the
    // preview but never fail it — inspecting must not be punished.
    // A real run refuses both (exit 2, nothing written).
    console.log(`drift-linter init --dry-run: nothing written; ${plan.length} file(s) under ${rootArg}:`);
    for (const e of plan) {
      const label =
        e.status === "missing" ? "would write"
        : e.status === "identical" ? "unchanged (already identical)"
        : e.status === "conflict"
          ? force ? "would overwrite (--force)"
                  : "conflict: exists with different content; a real run would refuse without --force"
          : `blocked: ${e.reason}; a real run would fail`;
      console.log(`--- ${e.display} (${label}) ---`);
      process.stdout.write(e.file.content);
      console.log("");
    }
    reportDetectedRuleFiles(root);
    console.log("re-run without --dry-run to write these files");
    return 0;
  }
  if (blocked.length) {
    console.error(`drift-linter: init cannot write ${blocked.length} file(s); nothing was written:`);
    for (const e of blocked) console.error(`  ${e.display}: ${e.reason}`);
    return 2;
  }
  if (conflicts.length && !force) {
    console.error(
      `drift-linter: refusing to overwrite ${conflicts.length} existing file(s) ` +
      "that differ (use --force); nothing was written:");
    for (const e of conflicts) console.error(`  ${e.display}`);
    return 2;
  }
  // Every target checked above; only now write.
  let wrote = 0;
  for (const e of plan) {
    if (e.status === "identical") { console.log(`unchanged ${e.display}`); continue; }
    try {
      mkdirSync(dirname(e.abs), { recursive: true });
      writeFileSync(e.abs, e.file.content);
    } catch (err) {
      throw new UsageError(`cannot write ${e.display}: ${(err as Error).message}`);
    }
    console.log(`wrote ${e.display}`);
    wrote++;
  }
  reportDetectedRuleFiles(root);
  console.log(wrote
    ? "next: commit the new file(s) — the workflow lints rule files on push and pull requests"
    : "drift-linter is already set up here");
  // The generated config cannot carry comments (JSON + unknown keys are
  // errors), so point at the documented key list here instead.
  console.log(
    "config keys: ignorePaths, ignoreReferences, ignoreScripts, exclude, ruleFiles, " +
    "severity, maxInstructionBytes, maxRuleFileTokens — documented at " +
    "https://github.com/guanyy07/drift-linter#configuration");
  return 0;
}

/** Changed files (repo-root-relative to `root`) for --changed-only. */
function gitChangedFiles(root: string, since: string | undefined): string[] {
  if (since !== undefined && since.startsWith("-"))
    throw new UsageError(`--since must be a git ref, got "${since}"`);
  const git = (args: string[]): string => {
    try {
      return execFileSync("git", ["-C", root, ...args],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = e as { stderr?: string; message: string };
      const detail = (err.stderr ?? "").trim().split("\n")[0] ?? err.message;
      throw new UsageError(
        `--changed-only needs a git repository${since ? ` and a valid --since ref` : ""}: ${detail}`);
    }
  };
  // Diagnostics are relative to `root`, git paths to the repo toplevel.
  const prefix = git(["rev-parse", "--show-prefix"]).trim();
  const files = new Set<string>();
  const add = (path: string) => {
    if (!path) return;
    if (prefix) {
      if (!path.startsWith(prefix)) return; // outside the linted root
      path = path.slice(prefix.length);
    }
    if (path) files.add(path);
  };
  // --name-status -z: STATUS\0path\0, renames/copies carry old AND new
  // (a rule file still referencing the old path is exactly the drift).
  const addDiff = (args: string[]) => {
    const parts = git(["diff", "--name-status", "-z", ...args]).split("\0");
    for (let i = 0; i < parts.length; i++) {
      const status = parts[i];
      if (!status) continue;
      add(parts[++i] ?? "");
      if (/^[RC]/.test(status)) add(parts[++i] ?? "");
    }
  };
  let hasHead = true;
  try { execFileSync("git", ["-C", root, "rev-parse", "--verify", "-q", "HEAD"],
    { stdio: "ignore" }); } catch { hasHead = false; }
  if (since !== undefined) addDiff([`${since}...HEAD`]);
  if (hasHead) addDiff(["HEAD"]);            // staged + unstaged
  else addDiff(["--cached"]);                // fresh repo: index vs empty tree
  for (const f of git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"))
    add(f);                                  // untracked rule files count too
  return [...files];
}

/**
 * Git-recorded renames (old -> current, relative to `root`) for dead-path
 * suggestions and --fix. Collected only when a dead path was found, so
 * clean repos never pay for `git log`. Working-tree renames (staged
 * `git mv`) outrank history; history is bounded to the newest 1000
 * commits with a timeout — on any git failure this degrades to "no
 * renames" (heuristic suggestions still work), never a lint failure.
 */
function collectGitRenames(root: string): Map<string, string> {
  const git = (args: string[], timeout?: number): string =>
    execFileSync("git", ["-C", root, ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 32 * 1024 * 1024, ...(timeout ? { timeout } : {}) });
  let prefix: string;
  try { prefix = git(["rev-parse", "--show-prefix"]).trim(); }
  catch { return new Map(); } // not a git repo: heuristics only
  const lines: string[] = [];
  let hasHead = true;
  try { execFileSync("git", ["-C", root, "rev-parse", "--verify", "-q", "HEAD"],
    { stdio: "ignore" }); } catch { hasHead = false; }
  try {
    lines.push(...git(["diff", ...(hasHead ? ["HEAD"] : ["--cached"]),
      "--name-status", "-M", "--diff-filter=R"]).split("\n"));
  } catch { /* working-tree renames are best-effort */ }
  if (hasHead) {
    try {
      lines.push(...git(["log", "-n", "1000", "--diff-filter=R", "-M",
        "--name-status", "--format="], 10_000).split("\n"));
    } catch { /* timeout / shallow oddities: no history renames */ }
  }
  const renames = new Map<string, string>();
  for (const [oldPath, newPath] of parseGitRenames(lines)) {
    if (prefix) {
      if (!oldPath.startsWith(prefix) || !newPath.startsWith(prefix)) continue;
      renames.set(oldPath.slice(prefix.length), newPath.slice(prefix.length));
    } else renames.set(oldPath, newPath);
  }
  return renames;
}

function main(): number {
  let parsed: Parsed;
  try { parsed = parseArgs(process.argv.slice(2)); }
  catch (e) {
    console.error(`drift-linter: ${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { positional, flags } = parsed;
  if (flags.has("--help") || flags.has("-h")) { console.log(HELP); return 0; }
  if (flags.has("--version") || flags.has("-v")) { console.log(VERSION); return 0; }
  try {
    // `init` is a subcommand, so a repo directory literally named
    // "init" is linted as ./init, not bare `init`.
    if (positional[0] === "init") return init(positional.slice(1), flags);
    if (flags.has("--compile")) {
      if (flags.has("--dry-run")) throw new UsageError("--dry-run only applies with init");
      if (positional.length) throw new UsageError(`unexpected argument: ${positional[0]}`);
      return compile(flags);
    }
    if (flags.has("--force") || flags.has("--check") || flags.has("--out") ||
        flags.has("--targets") || flags.has("--dry-run"))
      throw new UsageError(
        "--force only applies with init or --compile; " +
        "--check/--out/--targets only apply with --compile; " +
        "--dry-run only applies with init");
    if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`);
    const failOn = ((flags.get("--fail-on") as string | undefined) ?? "error") as "error" | "warn";
    if (failOn !== "error" && failOn !== "warn")
      throw new UsageError(`--fail-on must be "error" or "warn", got "${failOn}"`);
    const root = positional[0] ?? ".";
    if (!existsSync(root)) throw new UsageError(`path does not exist: ${root}`);
    const formats = ["--json", "--sarif", "--junit", "--github", "--codequality"].filter((f) => flags.has(f));
    if (formats.length > 1)
      throw new UsageError(`${formats.join(" and ")} are mutually exclusive`);
    const configPath = flags.get("--config") as string | undefined;
    let full = lintRepo(root, { configPath });
    // Dead paths get rename suggestions: only then is git history worth
    // reading. Re-lint with the rename map so diagnostics carry the
    // git-confirmed target (and a fix) where one exists.
    let renames = new Map<string, string>();
    if (full.diagnostics.some((d) => d.rule === "dead-link" || d.rule === "missing-path")) {
      renames = collectGitRenames(root);
      if (renames.size) full = lintRepo(root, { configPath, renames });
    }
    if (flags.has("--fix")) {
      if (flags.has("--update-baseline") || flags.has("--changed-only") ||
          flags.has("--since") || flags.has("--json") || flags.has("--sarif") ||
          flags.has("--junit") || flags.has("--github") || flags.has("--codequality"))
        throw new UsageError("--fix cannot combine with --update-baseline/--changed-only/--since/--json/--sarif/--junit/--github/--codequality");
      const outcome = applyFixes(resolve(root), full);
      for (const f of outcome.applied)
        console.log(`fixed ${f.file}:${f.line}  ${f.from} -> ${f.to}` +
          (f.replacements > 1 ? ` (${f.replacements} occurrences)` : ""));
      for (const f of outcome.skipped)
        console.log(`fix skipped ${f.file}:${f.line}  ${f.from} (${f.reason})`);
      if (!outcome.applied.length && !outcome.skipped.length)
        console.log("drift-linter --fix: no git-confirmed renames to apply " +
          "(heuristic \"moved?\" suggestions are never auto-applied)");
      if (outcome.applied.length)
        full = lintRepo(root, { configPath, renames });
    }
    // Baseline ratchet: known drift does not fail CI, new drift does,
    // and fixed entries surface as stale so the baseline only shrinks.
    const baselinePath = (flags.get("--baseline") as string | undefined) ??
      join(resolve(root), ".drift-baseline.json");
    if (flags.has("--update-baseline")) {
      if (flags.has("--changed-only") || flags.has("--since"))
        throw new UsageError("--update-baseline records the full picture; it cannot combine with --changed-only/--since");
      if (flags.has("--json") || flags.has("--sarif") || flags.has("--junit") || flags.has("--github") || flags.has("--codequality"))
        throw new UsageError("--update-baseline cannot combine with --json/--sarif/--junit/--github/--codequality");
      const baseline = buildBaseline(full);
      writeFileSync(baselinePath, serializeBaseline(baseline));
      console.log(
        `drift-linter: baseline written to ${baselinePath} ` +
        `(${full.diagnostics.length} known problem(s), ${baseline.entries.length} entr${baseline.entries.length === 1 ? "y" : "ies"}). ` +
        `Commit it; CI now fails only on new drift.`);
      return 0;
    }
    let result = full;
    let baselineNote: { suppressed: number; stale: number } | undefined;
    if (!flags.has("--no-baseline") && (flags.has("--baseline") || existsSync(baselinePath))) {
      let text: string;
      try { text = readFileSync(baselinePath, "utf8"); }
      catch (e) { throw new UsageError(`cannot read baseline ${baselinePath}: ${(e as Error).message}`); }
      const outcome = applyBaseline(full, parseBaseline(text, baselinePath));
      result = outcome.result;
      baselineNote = {
        suppressed: outcome.suppressed.length,
        stale: outcome.stale.reduce((n, e) => n + e.count, 0),
      };
    }
    // Changed-only composes after the baseline (stale detection needs
    // the full picture): of the new drift, keep what this change touched.
    let changedNote: { changedFiles: number; hidden: number } | undefined;
    if (flags.has("--changed-only") || flags.has("--since")) {
      const changed = gitChangedFiles(root, flags.get("--since") as string | undefined);
      const outcome = applyChangedOnly(result, changed);
      result = outcome.result;
      changedNote = { changedFiles: changed.length, hidden: outcome.hidden.length };
    }
    if (flags.has("--codequality"))
      console.log(JSON.stringify(formatGitlabCodeQuality(result), null, 2));
    else if (flags.has("--github")) console.log(formatGithubAnnotations(result));
    else if (flags.has("--junit")) console.log(formatJunit(result, { failOn }));
    else if (flags.has("--sarif")) console.log(JSON.stringify(formatSarif(result, { version: VERSION }), null, 2));
    else if (flags.has("--json"))
      console.log(JSON.stringify({
        ...result,
        ...(baselineNote ? { baseline: baselineNote } : {}),
        ...(changedNote ? { changedOnly: changedNote } : {}),
      }, null, 2));
    else {
      console.log(formatText(result));
      if (changedNote)
        console.log(
          `changed-only: ${changedNote.changedFiles} changed file(s)` +
          (changedNote.hidden
            ? `; ${changedNote.hidden} pre-existing problem(s) hidden (run without --changed-only for the full picture)`
            : ""));
      if (baselineNote && (baselineNote.suppressed || baselineNote.stale))
        console.log(
          `baseline: ${baselineNote.suppressed} known problem(s) suppressed` +
          (baselineNote.stale
            ? `; ${baselineNote.stale} stale entr${baselineNote.stale === 1 ? "y" : "ies"} (fixed since recording) — run --update-baseline to prune`
            : ""));
    }
    const bad = result.diagnostics.some((d) => failOn === "warn" || d.severity === "error");
    return bad ? 1 : 0;
  } catch (e) {
    if (e instanceof UsageError || e instanceof ConfigError) {
      console.error(`drift-linter: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

process.exit(main());
