#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPILE_TARGETS, ConfigError, compileRules, formatSarif, formatText, lintRepo } from "./index.js";

// Single source of truth: package.json (a hardcoded copy would itself drift).
const VERSION = (JSON.parse(readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8")) as { version: string }).version;
const HELP = `drift-linter ${VERSION} — Stop your AGENTS.md from lying to your coding agents

Usage:
  drift-linter [repoPath] [options]        Lint rule files (default repoPath: .)
  drift-linter --compile <source.md> [options]
                                           Compile one source file to every agent format

Lint options:
  --json                  Print diagnostics as JSON
  --sarif                 Print SARIF 2.1.0 (GitHub code scanning)
  --fail-on error|warn    Exit 1 on warnings too (default: error)
  --config <path>         Config file (default: <repoPath>/.drift-linter.json)

Compile options:
  --out <dir>             Output directory (default: .)
  --targets <list>        Comma-separated subset of: ${COMPILE_TARGETS.join(", ")}
  --force                 Overwrite existing files that differ
  --check                 Write nothing; exit 1 if outputs are missing or stale

General:
  -h, --help              Show this help
  -v, --version           Show version

Rule files checked: AGENTS.md, AGENTS.override.md, CLAUDE.md, GEMINI.md,
CONVENTIONS.md,
.cursor/rules/*.mdc, .github/copilot-instructions.md,
.github/instructions/*.instructions.md, .windsurf/rules/*.md,
.continue/rules/*.md, .claude/rules/*.md, .clinerules (plus config ruleFiles).

Exit codes: 0 = no drift at/above --fail-on (or compile up to date),
1 = drift found (or compile outputs stale), 2 = usage / config / IO error.
Suppress one line with <!-- drift-ignore --> or the next line with
<!-- drift-ignore-next-line -->.`;

class UsageError extends Error {}

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}
const VALUE_FLAGS = new Set(["--fail-on", "--config", "--compile", "--out", "--targets"]);
const BOOL_FLAGS = new Set(["--json", "--sarif", "--force", "--check", "--help", "-h", "--version", "-v"]);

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
    if (flags.has("--compile")) {
      if (positional.length) throw new UsageError(`unexpected argument: ${positional[0]}`);
      return compile(flags);
    }
    if (flags.has("--force") || flags.has("--check") || flags.has("--out") || flags.has("--targets"))
      throw new UsageError("--force/--check/--out/--targets only apply with --compile");
    if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`);
    const failOn = (flags.get("--fail-on") as string | undefined) ?? "error";
    if (failOn !== "error" && failOn !== "warn")
      throw new UsageError(`--fail-on must be "error" or "warn", got "${failOn}"`);
    const root = positional[0] ?? ".";
    if (!existsSync(root)) throw new UsageError(`path does not exist: ${root}`);
    if (flags.has("--json") && flags.has("--sarif"))
      throw new UsageError("--json and --sarif are mutually exclusive");
    const result = lintRepo(root, { configPath: flags.get("--config") as string | undefined });
    if (flags.has("--sarif")) console.log(JSON.stringify(formatSarif(result, { version: VERSION }), null, 2));
    else if (flags.has("--json")) console.log(JSON.stringify(result, null, 2));
    else console.log(formatText(result));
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
