import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export type Severity = "error" | "warn";
export type RuleId =
  | "dead-link" | "missing-path" | "missing-script" | "unreadable-file"
  | "oversized-instructions" | "token-budget" | "shadowed-rule-file"
  | "conflicting-directive" | "duplicate-instructions";
export interface Diagnostic {
  file: string; line: number; rule: RuleId; severity: Severity;
  message: string; reference: string;
  /**
   * Repo-relative path the dead reference probably moved to, when that is
   * unambiguous: a git-recorded rename, a unanimously renamed directory,
   * a unique same-name file, or a same-stem file in the same directory.
   * Absent when there is no single candidate — never a guess list.
   */
  suggestion?: string;
  /** How `suggestion` was established. Only `git-rename` is fixable. */
  suggestionSource?: "git-rename" | "moved-file" | "same-stem";
  /**
   * Exact replacement text for `reference` as written, present only for
   * git-confirmed 1:1 renames. `applyFixes` (CLI `--fix`) rewrites just
   * this reference on just this line; heuristic suggestions never carry
   * a fix, so `--fix` cannot act on a guess.
   */
  fix?: string;
}
export interface LintResult { diagnostics: Diagnostic[]; filesChecked: number; }

export interface DriftConfig {
  /** Referenced paths to never flag. Exact path, directory prefix (`docs/legacy/`), or glob-lite (`*` = one segment, `**` = any depth). */
  ignorePaths?: string[];
  /** Exact reference values to never flag (a path as written, or a script name; `script:<name>` also accepted). */
  ignoreReferences?: string[];
  /** Script names to never flag. */
  ignoreScripts?: string[];
  /** Rule files to skip, as repo-relative paths or glob-lite patterns (e.g. `examples/**`). */
  exclude?: string[];
  /** Extra rule files to check: basenames (`AI_RULES.md`) or repo-relative paths (`docs/agent-rules.md`). */
  ruleFiles?: string[];
  /** Per-rule severity override; `off` disables the rule. */
  severity?: Partial<Record<RuleId, Severity | "off">>;
  /**
   * Byte budget for the AGENTS.md chain (root -> nested) before Codex's
   * default `project_doc_max_bytes` truncates it. Default 32768 (32 KiB);
   * 0 disables the `oversized-instructions` rule. Raise it here if you
   * raised `project_doc_max_bytes` in your Codex config.
   */
  maxInstructionBytes?: number;
  /**
   * Estimated-token budget per rule file (`token-budget`, warn). The
   * estimate is documented on `estimateTokens` — it is not a tokenizer.
   * Default 4000; 0 disables.
   */
  maxRuleFileTokens?: number;
}
export interface LintOptions {
  /** Inline config; overrides the config file when given. */
  config?: DriftConfig;
  /** Explicit config file path. Default: `<root>/.drift-linter.json` when present. */
  configPath?: string;
  /**
   * Git-recorded renames, old repo-relative path -> current repo-relative
   * path (see `parseGitRenames`). The library itself never shells out to
   * git; the CLI collects these only when a dead path was found. Without
   * them, suggestions fall back to unambiguous moved-file heuristics and
   * nothing is auto-fixable.
   */
  renames?: ReadonlyMap<string, string> | Record<string, string>;
}

export class ConfigError extends Error {}

/** Rule-file basenames recognised anywhere in the tree. Names verified against vendor docs (2026-12). */
export const RULE_BASENAMES = new Set([
  "AGENTS.md",          // cross-tool standard (Codex, Cursor, Copilot, ...)
  "AGENTS.override.md", // Codex (takes precedence over AGENTS.md per directory)
  "CLAUDE.md",          // Claude Code
  "CLAUDE.local.md",    // Claude Code (personal)
  "GEMINI.md",          // Gemini CLI
  "CONVENTIONS.md",     // Aider (loaded via --read / read:)
  ".cursorrules",       // Cursor (legacy)
  ".windsurfrules",     // Windsurf (legacy)
  ".clinerules",        // Cline (single-file form)
]);
/** Directory-scoped rule files: [directory suffix segments, filename predicate]. */
const RULE_DIRS: Array<[string[], (name: string) => boolean]> = [
  [[".cursor", "rules"], (n) => n.endsWith(".mdc") || n.endsWith(".md")],
  [[".github"], (n) => n === "copilot-instructions.md"], // GitHub Copilot (note: not "muse-instructions.md")
  [[".github", "instructions"], (n) => n.endsWith(".instructions.md")],
  [[".windsurf", "rules"], (n) => n.endsWith(".md")],
  [[".continue", "rules"], (n) => n.endsWith(".md")],
  [[".claude", "rules"], (n) => n.endsWith(".md")],
  [[".clinerules"], (n) => n.endsWith(".md")],
];
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "coverage", ".next", ".nuxt", ".turbo",
  ".cache", "vendor", ".venv", "target", "out",
]);
/** First path segments that are build output / generated: legitimately absent in a clean checkout, never flag. */
const GENERATED_SEGMENTS = new Set([
  "dist", "build", "coverage", ".next", ".nuxt", ".turbo", "out", "target",
  "node_modules", ".cache", "tmp", ".tmp", "vendor", "generated",
]);
/** Generated segments anywhere in the path (`packages/next/dist/`, `app/node_modules/...`). */
const GENERATED_ANYWHERE = new Set([
  "dist", "node_modules", "coverage", ".next", ".nuxt", ".turbo", ".cache",
]);
/** Hidden directories that are normally committed; other dot-dirs are tool-generated/local (`.build/`, `.search-index/`). */
const COMMITTED_DOT_DIRS = new Set([
  ".github", ".cursor", ".claude", ".windsurf", ".continue", ".vscode",
  ".changeset", ".husky", ".storybook", ".devcontainer", ".git",
]);

// ---------------------------------------------------------------- config

const CONFIG_KEYS = new Set(["ignorePaths", "ignoreReferences", "ignoreScripts", "exclude", "ruleFiles", "severity", "maxInstructionBytes", "maxRuleFileTokens"]);
const RULE_IDS = new Set<string>([
  "dead-link", "missing-path", "missing-script", "unreadable-file",
  "oversized-instructions", "token-budget", "shadowed-rule-file",
  "conflicting-directive", "duplicate-instructions",
]);
export function validateConfig(raw: unknown, source = ".drift-linter.json"): DriftConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ConfigError(`${source}: top level must be a JSON object`);
  const cfg = raw as Record<string, unknown>;
  for (const key of Object.keys(cfg))
    if (!CONFIG_KEYS.has(key))
      throw new ConfigError(`${source}: unknown key "${key}" (allowed: ${[...CONFIG_KEYS].join(", ")})`);
  for (const key of ["ignorePaths", "ignoreReferences", "ignoreScripts", "exclude", "ruleFiles"] as const) {
    const v = cfg[key];
    if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string")))
      throw new ConfigError(`${source}: "${key}" must be an array of strings`);
  }
  for (const key of ["maxInstructionBytes", "maxRuleFileTokens"] as const) {
    const v = cfg[key];
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0))
      throw new ConfigError(`${source}: "${key}" must be a non-negative integer (0 disables the rule)`);
  }
  if (cfg.severity !== undefined) {
    if (typeof cfg.severity !== "object" || cfg.severity === null || Array.isArray(cfg.severity))
      throw new ConfigError(`${source}: "severity" must be an object`);
    for (const [rule, sev] of Object.entries(cfg.severity as Record<string, unknown>)) {
      if (!RULE_IDS.has(rule)) throw new ConfigError(`${source}: unknown rule "${rule}" in "severity"`);
      if (sev !== "error" && sev !== "warn" && sev !== "off")
        throw new ConfigError(`${source}: severity for "${rule}" must be "error", "warn" or "off"`);
    }
  }
  return cfg as DriftConfig;
}

export function loadConfig(root: string, options: LintOptions = {}): DriftConfig {
  if (options.config) return validateConfig(options.config, "inline config");
  const path = options.configPath ? resolve(options.configPath) : join(root, ".drift-linter.json");
  if (!existsSync(path)) {
    if (options.configPath) throw new ConfigError(`config file not found: ${path}`);
    return {};
  }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { throw new ConfigError(`${path}: invalid JSON (${(e as Error).message})`); }
  return validateConfig(parsed, path);
}

/** Glob-lite: exact match, dir/ prefix, * within a segment, globstar across segments (globstar-slash also matches zero directories; a trailing globstar matches the directory itself). Nothing else is special. */
export function matchPattern(pattern: string, value: string): boolean {
  const p = pattern.replace(/^\.\//, "");
  const v = value.replace(/^\.\//, "");
  if (p.endsWith("/") && !p.includes("*")) return v === p.slice(0, -1) || v.startsWith(p);
  if (!p.includes("*")) return v === p;
  let re = "^";
  for (let i = 0; i < p.length; i++) {
    if (p.startsWith("**/", i)) { re += "(?:.*/)?"; i += 2; }
    else if (p.startsWith("/**", i) && i + 3 === p.length) { re += "(?:/.*)?"; i += 2; }
    else if (p.startsWith("**", i)) { re += ".*"; i += 1; }
    else if (p[i] === "*") re += "[^/]*";
    else re += p[i].replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`).test(v);
}
const matchesAny = (patterns: string[] | undefined, value: string): boolean =>
  (patterns ?? []).some((p) => matchPattern(p, value));

// ---------------------------------------------------------------- discovery

function isRuleFile(root: string, file: string, config: DriftConfig): boolean {
  const name = basename(file);
  if (RULE_BASENAMES.has(name)) return true;
  const rel = relative(root, file).split(sep).join("/");
  const dirSegs = rel.split("/").slice(0, -1);
  for (const [suffix, pred] of RULE_DIRS)
    if (pred(name) && suffix.every((s, i) => dirSegs[dirSegs.length - suffix.length + i] === s)) return true;
  for (const extra of config.ruleFiles ?? [])
    if (extra.includes("/") ? rel === extra.replace(/^\.\//, "") : name === extra) return true;
  return false;
}

export function findRuleFiles(rootInput: string, config: DriftConfig = {}): string[] {
  const root = resolve(rootInput);
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (dir: string): void => {
    let real: string;
    try { real = realpathSync(dir); } catch { return; }
    if (seen.has(real)) return; // symlink cycle guard
    seen.add(real);
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.has(e)) walk(p); }
      else if (isRuleFile(root, p, config)) {
        const rel = relative(root, p).split(sep).join("/");
        if (!matchesAny(config.exclude, rel)) out.push(p);
      }
    }
  };
  walk(root);
  // `CLAUDE.md -> AGENTS.md` symlinks are common: check each real file once.
  const byReal = new Map<string, string>();
  for (const f of out.sort()) {
    let real = f;
    try { real = realpathSync(f); } catch { /* keep path */ }
    if (!byReal.has(real)) byReal.set(real, f);
  }
  return [...byReal.values()].sort();
}

// ---------------------------------------------------------------- extraction

/** Blank out YAML frontmatter (Cursor/Copilot globs are not real paths), keeping line numbers. */
/** Strip a UTF-8 BOM and normalise CRLF/CR to LF (Windows-authored rules). */
export function normalizeContent(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

export function stripFrontmatter(content: string): string {
  content = normalizeContent(content);
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return content;
  const head = content.slice(0, end + 4);
  return head.replace(/[^\n]/g, " ") + content.slice(end + 4);
}

// Note: no `env` — `process.env` is a member expression, not a file.
const PATH_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdc|yml|yaml|toml|py|go|rs|sh|bash|zsh|css|scss|html|txt|lock|cfg|ini|sql|proto|graphql|vue|svelte)$/i;
/** Naming-convention examples, not files: `kebab-case.ts`, `PascalCase.tsx`, ... */
const NAMING_PLACEHOLDER = /^(kebab-case|camelCase|PascalCase|snake_case|SCREAMING_SNAKE_CASE)(\..+)?$/;

/**
 * Normalise a candidate token to a repo-relative path worth checking,
 * or return null when it is not a repo path reference (URL, anchor,
 * absolute/home/env-var path, placeholder, glob, generated output, ...).
 */
export function normalizePathRef(
  raw: string,
  opts: { decode?: boolean; allowSpace?: boolean } = {},
): string | null {
  let v = raw.trim().replace(/^<|>$/g, "");
  // Markdown link destinations are URLs: `docs/Getting%20Started.md` names
  // the file with a space. Decode (guarded: a malformed % must not throw)
  // only for link destinations, not code spans where % is literal.
  if (opts.decode && /%[0-9a-fA-F]{2}/.test(v)) {
    try { v = decodeURIComponent(v); } catch { /* keep literal */ }
  }
  if (v.includes("...") || v.includes("…")) return null; // `it/...`, `src/…` — ellipsis placeholder (check before stripping dots)
  v = v.replace(/[),;]+$/, "").replace(/(?<!\.)\.$/, "");
  if (!v || v.length > 200) return null;
  // Non-ASCII filenames are real (`docs/指南.md`, `docs/café.md`) and must
  // be checked like any other path; only symbol/format characters mark a
  // placeholder (`worker-♫/`, emoji, zero-width tricks). NFC-normalise so
  // a reference typed on macOS (NFD) matches the NFC name in git.
  v = v.normalize("NFC");
  for (const ch of v)
    if (ch.codePointAt(0)! > 0x7f && /[\p{S}\p{C}]/u.test(ch)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(v)) return null;      // any URI scheme: https:, mailto:, file:, vscode:
  if (v.startsWith("//") || v.startsWith("#")) return null;  // protocol-relative URL, anchor
  if (v.startsWith("/") || v.startsWith("~") || v.startsWith("$") || v.startsWith("%")) return null; // absolute, home, env
  if (/^[a-zA-Z]:[\\/]/.test(v) || v.startsWith("\\\\")) return null; // Windows / UNC absolute
  if (/[<>{}*$?\\^|&"'`=]/.test(v) || v.includes("...") || (!opts.allowSpace && v.includes(" "))) return null; // placeholder/glob/regex/shell
  if (v.startsWith("@")) return null;                        // scoped package ( @imports handled separately )
  v = v.split("#")[0].split("?")[0];                         // fragment / query
  v = v.replace(/:\d+(?::\d+)?$/, "");                       // :line[:col] suffix
  if (!v || v.includes(":")) return null;                    // host:port and friends
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(v)) return null;      // date
  if (v.startsWith("path/to/") || v === "path/to") return null; // doc placeholder
  const segsAll = v.replace(/^\.\//, "").split("/").filter((s) => s && s !== "." && s !== "..");
  const first = segsAll[0] ?? "";
  if (GENERATED_SEGMENTS.has(first)) return null;            // build output, absent in clean CI
  if (segsAll.some((s) => GENERATED_ANYWHERE.has(s) || s.endsWith("-dist"))) return null; // packages/next/dist/, wrangler-dist/cli.js
  if (v.includes("/") && first.startsWith(".") && first.length > 1 && !COMMITTED_DOT_DIRS.has(first))
    return null;                                             // tool-generated hidden dir: .build/, .search-index/
  const base = basename(v);
  if (/^\.env(\..+)?$/.test(base)) return null;              // secrets file, legitimately absent
  if (/(^|\.)local\./.test(base)) return null;               // machine-local copy target (config/local.json style)
  if (/\.generated\./.test(base)) return null;               // generated artifact (ThirdPartyNotices.generated.txt)
  if (/^\.[a-z0-9]+(\.[a-z0-9]+)*$/i.test(base) && PATH_EXT.test(base)) return null; // extension-only token: .spec.ts, .mjs
  if (NAMING_PLACEHOLDER.test(base)) return null;            // naming-convention example, not a file
  if (!v.includes("/")) return PATH_EXT.test(v) ? v : null;  // bare filename needs a known extension
  const segs = v.split("/").filter((s) => s && s !== "." && s !== "..");
  if (segs.length && segs.every((s) => /^[A-Z][A-Z0-9]*$/.test(s))) return null; // CI/CD and other acronyms
  return v;
}

export type ScriptScope =
  | { type: "default" }                       // nearest package.json upward + repo root
  | { type: "dir"; dir: string }              // cd <dir> && ..., --prefix/--dir
  | { type: "package"; target: string; targets?: string[] } // pnpm --filter / yarn workspace / npm -w / turbo --filter / nx project
  | { type: "fanout" };                       // pnpm -r / npm --workspaces / yarn workspaces run / turbo run / nx run-many

export interface Reference {
  kind: "link" | "path" | "script";
  value: string;
  line: number;
  scope?: ScriptScope;
  /** Script referenced without `run` (`pnpm tsx`): may be a dependency binary, not a script. */
  runless?: boolean;
  /** Task-runner reference (`turbo run build`, `nx run app:test`): value is the task/target name. */
  runner?: "turbo" | "nx";
}

const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Subcommands that are never package.json scripts, per manager (run-less form). */
const BUILTINS: Record<string, Set<string>> = {
  npm: new Set(["install", "ci", "exec", "dlx", "init", "publish", "add", "remove", "update", "link", "pack", "version", "view", "audit", "cache", "config", "doctor", "explain", "fund", "ls", "list", "outdated", "ping", "prefix", "root", "search", "token", "whoami", "help", "run-script"]),
  pnpm: new Set(["install", "add", "remove", "update", "dlx", "exec", "create", "init", "publish", "link", "unlink", "store", "fetch", "deploy", "env", "setup", "approve-builds", "ignored-builds", "why", "list", "ls", "outdated", "audit", "root", "bin", "help"]),
  yarn: new Set(["install", "add", "remove", "up", "upgrade", "dlx", "exec", "create", "init", "publish", "link", "unlink", "node", "config", "cache", "info", "why", "list", "outdated", "audit", "bin", "help", "set", "plugin", "version", "pack", "npm"]),
  bun: new Set(["install", "add", "remove", "update", "x", "create", "init", "publish", "link", "unlink", "build", "test", "repl", "upgrade", "pm", "help"]),
};
/** npm/bun only run these lifecycle scripts without `run`. */
const RUNLESS_LIFECYCLE = new Set(["test", "start", "stop", "restart"]);
const SCRIPT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9:_.-]*$/; // no `/`: `bun run file.ts` runs a file, not a script

/** Turbo subcommands that are never tasks. `run`/`watch` take task names; a bare task name is shorthand for `run`. */
const TURBO_BUILTINS = new Set([
  "login", "logout", "link", "unlink", "prune", "gen", "generate", "daemon",
  "bin", "ls", "query", "help", "version", "docs", "telemetry",
]);
/** Turbo flags that consume the next token as their value. */
const TURBO_VALUE_FLAGS = new Set([
  "--concurrency", "--output-logs", "--env-mode", "--cache-dir", "--graph",
  "--ui", "--log-order", "--log-prefix", "--framework-inference",
]);
/** Nx subcommands that are never targets. */
const NX_BUILTINS = new Set([
  "graph", "list", "show", "reset", "repair", "migrate", "init", "add", "g",
  "generate", "new", "daemon", "report", "help", "version", "workspace-generator",
  "workspace-lint", "connect-to-nx-cloud", "view-logs", "sync", "import",
]);

/**
 * `turbo run build test --filter=@acme/web`, `turbo build`, `turbo watch dev`.
 * Every named task is a reference. `--` ends task parsing (pass-through args
 * belong to the tasks, not to turbo). Unknown bare flags are skipped without
 * consuming a value: eating a task name would hide drift, while a flag value
 * mistaken for a task is the rarer shape (known value flags are listed).
 */
function parseTurbo(args: string[], line: number, allowRunless: boolean): Reference[] {
  const sub = args[0];
  if (!sub || TURBO_BUILTINS.has(sub)) return [];
  let rest: string[];
  if (sub === "run" || sub === "watch") rest = args.slice(1);
  else if (sub.startsWith("-")) return []; // `turbo --version` etc.
  else {
    if (!allowRunless) return []; // prose: "turbo build" as a noun phrase is not a command
    rest = args;
  }
  const filters: string[] = [];
  const tasks: string[] = [];
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k];
    if (a === "--") break;
    const eq = a.match(/^(--filter|-F)=(.+)$/);
    if (eq) { filters.push(eq[2]); continue; }
    if (a === "--filter" || a === "-F") { if (rest[k + 1]) filters.push(rest[++k]); continue; }
    if (TURBO_VALUE_FLAGS.has(a)) { k++; continue; }
    if (a.startsWith("-")) continue;
    if (SCRIPT_NAME.test(a) && !PATH_EXT.test(a)) tasks.push(a);
  }
  const scope: ScriptScope = filters.length
    ? { type: "package", target: filters[0], targets: filters }
    : { type: "fanout" };
  return tasks.map((value) => ({ kind: "script" as const, value, line, scope, runner: "turbo" as const }));
}

/**
 * Nx forms: `nx run app:build[:prod]`, `nx build app` (target shorthand,
 * code spans/fences only), `nx run-many -t build,test [-p app,web]`,
 * `nx affected --target=build`. A named project scopes the check to that
 * project; no project means any project may define the target.
 */
function parseNx(args: string[], line: number, allowRunless: boolean): Reference[] {
  const sub = args[0];
  if (!sub || NX_BUILTINS.has(sub) || sub.startsWith("-")) return [];
  const mk = (value: string, scope: ScriptScope): Reference[] =>
    SCRIPT_NAME.test(value) && !PATH_EXT.test(value)
      ? [{ kind: "script", value, line, scope, runner: "nx" }] : [];
  if (sub === "run") {
    const spec = args.slice(1).find((a) => !a.startsWith("-"));
    if (!spec) return [];
    const [project, target] = spec.split(":");
    if (!target) return []; // `nx run app` names no target we can check
    return mk(target, { type: "package", target: project });
  }
  if (sub === "run-many" || sub === "affected") {
    const targets: string[] = [];
    const projects: string[] = [];
    for (let k = 1; k < args.length; k++) {
      const a = args[k];
      if (a === "--") break;
      const eq = a.match(/^(--targets?|-t|--projects?|-p)=(.+)$/);
      const list = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);
      if (eq) { (eq[1].startsWith("--t") || eq[1] === "-t" ? targets : projects).push(...list(eq[2])); continue; }
      if (a === "-t" || a === "--target" || a === "--targets") { if (args[k + 1]) targets.push(...list(args[++k])); continue; }
      if (a === "-p" || a === "--project" || a === "--projects") { if (args[k + 1]) projects.push(...list(args[++k])); continue; }
    }
    const scope: ScriptScope = projects.length
      ? { type: "package", target: projects[0], targets: projects }
      : { type: "fanout" };
    return targets.flatMap((t) => mk(t, scope));
  }
  // Target shorthand: `nx build app`. In prose this is indistinguishable
  // from ordinary words, so it needs a code span / fence like run-less scripts.
  if (!allowRunless) return [];
  const project = args.slice(1).find((a) => !a.startsWith("-"));
  return mk(sub, project ? { type: "package", target: project } : { type: "fanout" });
}

/** Parse one shell-ish command segment; returns script/task references (possibly several). */
function parseCommand(segment: string, line: number, cdDir: string | null, allowRunless: boolean): Reference[] {
  const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^['"`(]+|['"`,;)]+$/g, "")).filter(Boolean);
  let i = 0;
  while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) || tokens[i] === "cross-env" || tokens[i] === "env")) i++;
  // Runner wrappers: `npx turbo run build`, `pnpm exec nx run app:test`.
  if ((tokens[i] === "npx" || tokens[i] === "bunx") && (tokens[i + 1] === "turbo" || tokens[i + 1] === "nx")) i++;
  else if (MANAGERS.has(tokens[i] ?? "") && ["dlx", "exec", "x"].includes(tokens[i + 1] ?? "") &&
           (tokens[i + 2] === "turbo" || tokens[i + 2] === "nx")) i += 2;
  const mgr = tokens[i];
  if (mgr === "turbo") return parseTurbo(tokens.slice(i + 1), line, allowRunless);
  if (mgr === "nx") return parseNx(tokens.slice(i + 1), line, allowRunless);
  if (!mgr || !MANAGERS.has(mgr)) return [];
  let scope: ScriptScope = cdDir ? { type: "dir", dir: cdDir } : { type: "default" };
  const args = tokens.slice(i + 1);
  let j = 0;
  const nextValue = (): string | undefined => args[++j];
  while (j < args.length) {
    const a = args[j];
    const eq = a.match(/^(--filter|--workspace|-w|-F|--dir|--prefix|--cwd)=(.+)$/);
    if (eq) {
      // `--filter=@acme/web` targets exactly that package, same as the
      // space-separated form; treating it as untargeted would let the
      // root/workspace fallback mask a deleted script.
      if (["--filter", "--workspace", "-w", "-F"].includes(eq[1]))
        scope = { type: "package", target: eq[2] };
      else scope = { type: "dir", dir: eq[2] };
    } else if (a === "--filter" || a === "-F" || a === "-w" || a === "--workspace") {
      const t = nextValue(); if (t) scope = { type: "package", target: t };
    } else if (a === "--dir" || a === "-C" || a === "--prefix" || a === "--cwd") {
      const t = nextValue(); if (t) scope = { type: "dir", dir: t };
    } else if (a === "-r" || a === "--recursive" || a === "--workspaces") {
      scope = { type: "fanout" };
    } else if (a.startsWith("-")) {
      // other flag; `--flag=value` carries its value, bare flags here take none we care about
    } else break;
    j++;
  }
  const sub = args[j];
  if (!sub) return [];
  const rest = args.slice(j + 1).filter((a) => !a.startsWith("-"));
  const fanoutTail = args.slice(j + 1).includes("--workspaces");
  const mk = (name: string | undefined, runless = false): Reference | null =>
    name && SCRIPT_NAME.test(name) && !PATH_EXT.test(name) && !BUILTINS[mgr].has(name)
      ? { kind: "script", value: name, line, scope: fanoutTail ? { type: "fanout" } : scope, runless }
      : null;
  if (sub === "run" || sub === "run-script") return [mk(rest[0])].filter((r): r is Reference => r !== null);
  if (mgr === "yarn" && sub === "workspace") {
    const [target, maybeRun, script] = [args[j + 1], args[j + 2], args[j + 3]];
    if (!target) return [];
    scope = { type: "package", target };
    return [maybeRun === "run" ? mk(script) : mk(maybeRun, true)].filter((r): r is Reference => r !== null);
  }
  if (mgr === "yarn" && sub === "workspaces") {
    scope = { type: "fanout" };
    // Berry: `yarn workspaces foreach -A run lint` — the script follows
    // the `run` token; without this, "foreach" itself was flagged missing.
    if (args[j + 1] === "foreach") {
      const runAt = args.indexOf("run", j + 2);
      return runAt === -1 ? [] : [mk(args[runAt + 1])].filter((r): r is Reference => r !== null);
    }
    return [args[j + 1] === "run" ? mk(args[j + 2]) : mk(args[j + 1], true)].filter((r): r is Reference => r !== null);
  }
  if (!allowRunless) return []; // prose: "yarn is great" is not a script reference
  if (BUILTINS[mgr].has(sub)) return [];
  if ((mgr === "npm" || mgr === "bun") && !RUNLESS_LIFECYCLE.has(sub)) return [];
  return [mk(sub, true)].filter((r): r is Reference => r !== null);
}

/**
 * Extract script references from shell-ish text (code span or fenced line).
 * `cd` persists across `;`/`&&` (shell semantics) and, inside a fenced
 * block, across lines — the caller threads the returned cd state through.
 * Returns the cd directory in effect after this text (null = repo root,
 * "~" = somewhere unresolvable, which suppresses flagging).
 */
function extractScripts(
  text: string, line: number, allowRunless: boolean, out: Reference[],
  cdDir: string | null = null,
): string | null {
  for (const part of text.split(/(\s*&&\s*|\s*;\s*|\s*\|\|\s*|\s*\|\s*)/)) {
    if (/^\s*(&&|\|\||\|)\s*$/.test(part)) continue;
    const seg = part.trim();
    const cd = seg.match(/^cd(?:\s+(\S+))?$/);
    if (cd) {
      const target = cd[1]?.replace(/^['"]|['"]$/g, "");
      // `cd` alone / `cd -` / `cd ~` leave the repo: mark unresolvable.
      cdDir = !target || target === "-" || target.startsWith("~") ? "~"
        : cdDir && cdDir !== "~" && !target.startsWith("/")
          ? `${cdDir}/${target}` : target;
      continue;
    }
    out.push(...parseCommand(seg, line, cdDir, allowRunless));
  }
  return cdDir;
}

/** Yield inline-link destinations from a line, honouring balanced parens. */
function linkDestinations(text: string): string[] {
  const out: string[] = [];
  const re = /(?<!!)\[[^\]]*\]\(\s*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let i = re.lastIndex;
    if (text[i] === "<") {
      const end = text.indexOf(">", i);
      if (end === -1) continue;
      out.push(text.slice(i, end + 1));
      re.lastIndex = end + 1;
      continue;
    }
    let depth = 0;
    const start = i;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "(") depth++;
      else if (c === ")") { if (depth === 0) break; depth--; }
      else if (/\s/.test(c) && depth === 0) break; // title follows
      i++;
    }
    if (i > start) out.push(text.slice(start, i).replace(/\\([()])/g, "$1"));
    re.lastIndex = Math.max(re.lastIndex, i);
  }
  return out;
}

interface CommentState { inComment: boolean }

/**
 * Blank out HTML comments on one line, threading multi-line comment state
 * through `state`. Commented-out references are retired text, not drift —
 * the same convention as strikethrough and `diff` removals. Comment
 * markers inside a code span are literal (`` `<!--` `` documents the
 * syntax, it does not open a comment), and the abrupt closings `<!-->` /
 * `<!--->` / `--!>` must not swallow the rest of the file. An unterminated
 * comment runs to end of file, as it does when rendered.
 */
function blankHtmlComments(text: string, state: CommentState): string {
  let out = "";
  let i = 0;
  const escaped = (at: number): boolean => {
    let n = 0;
    while (at - n - 1 >= 0 && text[at - n - 1] === "\\") n++;
    return n % 2 === 1;
  };
  while (i < text.length) {
    if (state.inComment) {
      const close = /--!?>/.exec(text.slice(i));
      if (!close) return out + " ".repeat(text.length - i);
      const end = i + close.index + close[0].length;
      out += " ".repeat(end - i);
      i = end;
      state.inComment = false;
      continue;
    }
    if (text.startsWith("<!--", i) && !escaped(i)) {
      const abrupt = text.startsWith("<!-->", i) ? 5 : text.startsWith("<!--->", i) ? 6 : 0;
      if (abrupt) { out += " ".repeat(abrupt); i += abrupt; continue; }
      out += "    ";
      i += 4;
      state.inComment = true;
      continue;
    }
    if (text[i] === "`" && !escaped(i)) {
      // Copy a whole code span verbatim so comment markers inside it stay
      // literal; an unmatched backtick run is prose, not a span.
      let len = 0;
      while (text[i + len] === "`") len++;
      const closeAt = text.indexOf("`".repeat(len), i + len);
      if (closeAt !== -1) {
        out += text.slice(i, closeAt + len);
        i = closeAt + len;
        continue;
      }
    }
    out += text[i];
    i++;
  }
  return out;
}

/**
 * Text on `raw` where a `drift-ignore` marker counts: the whole line,
 * unless the line starts inside a multi-line comment — then only what
 * follows the comment's close (a marker buried in retired text must not
 * suppress the next real line).
 */
function driftMarkerText(raw: string, startedInComment: boolean): string {
  if (!startedInComment) return raw;
  const close = /--!?>/.exec(raw);
  return close ? raw.slice(close.index + close[0].length) : "";
}

export function extractReferences(content: string): Reference[] {
  const refs: Reference[] = [];
  const lines = stripFrontmatter(content).split("\n");
  // Fenced blocks: ``` or ~~~, any length >= 3. A longer fence can contain
  // shorter fence lines (docs about Markdown itself); only a same-char
  // fence at least as long closes it.
  let fence: { char: string; len: number; lang: string } | null = null;
  let fenceCd: string | null = null;
  let ignoreNext = false;
  const comments: CommentState = { inComment: false };
  lines.forEach((raw, i) => {
    const line = i + 1;
    const startedInComment = comments.inComment;
    // A fence marker inside a comment is retired text, not a fence; inside
    // a fence, comment markers are literal code, not comments.
    if (!startedInComment) {
      const fenceMatch = raw.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const [, marker, info] = fenceMatch;
        if (fence === null) {
          // CommonMark: a backtick fence's info string cannot contain backticks.
          if (!(marker[0] === "`" && info.includes("`"))) {
            fence = { char: marker[0], len: marker.length, lang: info.trim().split(/\s+/)[0] ?? "" };
            fenceCd = null;
            return;
          }
        } else if (marker[0] === fence.char && marker.length >= fence.len && info.trim() === "") {
          fence = null;
          fenceCd = null;
          return;
        }
      }
    }
    const markers = fence !== null ? raw : driftMarkerText(raw, startedInComment);
    // Skipped lines still advance comment state: an ignored line may open
    // a multi-line comment whose body must stay retired.
    const skip = (): void => { if (fence === null) blankHtmlComments(raw, comments); };
    if (markers.includes("drift-ignore-next-line")) { ignoreNext = true; skip(); return; }
    if (ignoreNext) { ignoreNext = false; skip(); return; }
    if (markers.includes("drift-ignore")) { skip(); return; }
    if (fence?.lang === "diff" && /^\s*-/.test(raw)) return; // removed lines describe the past
    const uncommented = fence !== null ? raw : blankHtmlComments(raw, comments);
    const text = uncommented.replace(/~~[^~]*~~/g, " "); // strikethrough = explicitly deprecated
    if (fence !== null) {
      fenceCd = extractScripts(text, line, true, refs, fenceCd);
      return;
    }
    // Code spans first, blanked out before scanning prose: link/anchor/
    // @import syntax quoted in a code span (`` `[guide](docs/x.md)` ``)
    // is an example of the syntax, not a reference. Code spans, including
    // double-backtick spans used to quote code that itself contains
    // backticks: `` `src/x.ts` ``.
    const prose = text.replace(/(`+)([^\n]+?)\1/g, (_whole, _ticks: string, inner: string) => {
      const v = inner.trim().replace(/^`+|`+$/g, "").trim();
      // Quoted Markdown link/image syntax is an example, not a path
      // (`app/[slug]/page.tsx` has brackets but no `](`, and stays checked).
      if (/!?\[[^\]]*\]\(/.test(v)) return " ";
      const before = refs.length;
      extractScripts(v, line, true, refs);
      if (refs.length === before) {
        const p = normalizePathRef(v);
        if (p) refs.push({ kind: "path", value: p, line });
      }
      return " ";
    });
    // Reference-style link definitions: `[label]: docs/guide.md "Title"`.
    // Footnote definitions (`[^1]: ...`) are prose, not path references.
    const refDef = prose.match(/^\s{0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]+>|\S+)/);
    if (refDef) {
      const v = normalizePathRef(refDef[1], { decode: true, allowSpace: refDef[1].startsWith("<") });
      if (v) refs.push({ kind: "link", value: v, line });
    }
    // Markdown links (not images: badges/assets are not contract references).
    // Destinations may contain balanced parentheses (`docs/file(1).md`),
    // angle-bracket form with spaces (`<docs/my file.md>`), and an optional
    // title — parse the destination instead of stopping at the first `)`.
    for (const dest of linkDestinations(prose)) {
      const v = normalizePathRef(dest, { decode: true, allowSpace: dest.startsWith("<") });
      if (v) refs.push({ kind: "link", value: v, line });
    }
    // HTML anchors are links too (`<a href="docs/guide.md">`).
    for (const m of prose.matchAll(/<a\s[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
      const v = normalizePathRef(m[1] ?? m[2], { decode: true, allowSpace: true });
      if (v) refs.push({ kind: "link", value: v, line });
    }
    // @imports (Claude Code / Gemini CLI): @docs/foo.md, @./local.md
    for (const m of prose.matchAll(/(?:^|\s)@(\.?\.?\/[^\s`]+|[\p{L}\p{N}._-]+\/[^\s`]*\.[A-Za-z0-9]+)/gu)) {
      const v = normalizePathRef(m[1]);
      if (v) refs.push({ kind: "path", value: v, line });
    }
    // Prose: only explicit `run` / targeted forms count as script references.
    extractScripts(prose, line, false, refs);
  });
  // De-duplicate identical references on the same line.
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = `${r.kind}:${r.value}:${r.line}:${JSON.stringify(r.scope ?? null)}:${r.runless ?? false}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------- packages

interface Pkg {
  dir: string; name?: string; scripts: Set<string>; bins: Set<string>; repository?: string;
  /** Nx targets declared in package.json (`nx.targets`). */
  nxTargets: Set<string>;
  /** Legacy turbo pipeline tasks declared in package.json (`turbo.pipeline`). */
  turboTasks: Set<string>;
}

/** Dependency name -> binary name when they differ (`pnpm tsc` runs typescript's bin). */
const BIN_ALIASES: Record<string, string> = {
  typescript: "tsc", "@playwright/test": "playwright", "@biomejs/biome": "biome",
  "@angular/cli": "ng", "@nestjs/cli": "nest", "vue-tsc": "vue-tsc",
};

type PkgCache = Map<string, Pkg | null>;
function readPkg(dir: string, cache?: PkgCache): Pkg | null {
  if (cache?.has(dir)) return cache.get(dir)!;
  const pkg = readPkgUncached(dir);
  cache?.set(dir, pkg);
  return pkg;
}
function readPkgUncached(dir: string): Pkg | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name?: string; scripts?: Record<string, string>;
      dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
      repository?: string | { url?: string };
      nx?: { targets?: Record<string, unknown> };
      turbo?: { pipeline?: Record<string, unknown>; tasks?: Record<string, unknown> };
    };
    const bins = new Set<string>();
    for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]) {
      bins.add(dep.split("/").pop()!); // @scope/name -> name (the usual bin name)
      if (BIN_ALIASES[dep]) bins.add(BIN_ALIASES[dep]);
    }
    const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    return {
      dir, name: pkg.name, scripts: new Set(Object.keys(pkg.scripts ?? {})), bins, repository,
      nxTargets: new Set(Object.keys(pkg.nx?.targets ?? {})),
      turboTasks: new Set([...Object.keys(pkg.turbo?.pipeline ?? {}), ...Object.keys(pkg.turbo?.tasks ?? {})]),
    };
  } catch { return null; }
}

/** `owner/repo` for this checkout, from package.json repository or the git origin remote. */
function ownRepoSlug(root: string, rootPkg: Pkg | null): string | null {
  const fromUrl = (url: string | undefined): string | null => {
    const m = url?.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
    return m ? `${m[1]}/${m[2]}` : null;
  };
  const fromPkg = fromUrl(rootPkg?.repository);
  if (fromPkg) return fromPkg;
  try {
    const cfg = readFileSync(join(root, ".git", "config"), "utf8");
    return fromUrl(cfg.match(/url\s*=\s*(\S+)/)?.[1]);
  } catch { return null; }
}

/**
 * Workspace member globs from `pnpm-workspace.yaml` (`packages:`), or null
 * when there is no usable declaration — no file, no `packages:` key (the
 * file may exist only for catalog/settings), or syntax we do not model
 * (anchors, extglobs, character classes). Null means "every package.json
 * under root counts", the pre-existing behaviour: when in doubt we widen
 * the member set rather than risk a false missing-script. An explicit
 * empty list is honoured (root only).
 */
function pnpmWorkspaceGlobs(root: string): string[] | null {
  let text: string;
  try { text = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"); }
  catch { return null; }
  const lines = text.split(/\r?\n/);
  const unquote = (s: string): string => {
    s = s.trim().replace(/\s+#.*$/, "").trim();
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))
      return s.slice(1, -1);
    return s;
  };
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^packages\s*:\s*(.*)$/);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest.startsWith("[")) { // flow style: packages: ['a/*', "b/*"]
      if (!rest.endsWith("]")) return null;
      const inner = rest.slice(1, -1).trim();
      if (inner === "") return [];
      // Split on top-level commas only: '{packages,apps}/*' is one glob.
      const items: string[] = [];
      let depth = 0, quote = "", last = 0;
      for (let k = 0; k < inner.length; k++) {
        const c = inner[k];
        if (quote) { if (c === quote) quote = ""; }
        else if (c === "'" || c === '"') quote = c;
        else if (c === "{") depth++;
        else if (c === "}") depth--;
        else if (c === "," && depth === 0) { items.push(inner.slice(last, k)); last = k + 1; }
      }
      items.push(inner.slice(last));
      return items.map(unquote);
    }
    if (rest !== "" && !rest.startsWith("#")) return null; // anchor/alias etc.
    const globs: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (/^\s*(#.*)?$/.test(line)) continue;
      const item = line.match(/^\s+-\s+(.+)$/) ?? line.match(/^-\s+(.+)$/);
      if (!item) break; // dedent to the next key: list is over
      globs.push(unquote(item[1]));
    }
    return globs;
  }
  return null;
}

/** Expand `{a,b}` alternation (one level, nestable via recursion). */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  let depth = 0;
  for (let i = open; i < pattern.length; i++) {
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "}" && --depth === 0) {
      const inner = pattern.slice(open + 1, i);
      const parts: string[] = [];
      let d = 0, last = 0;
      for (let k = 0; k < inner.length; k++) {
        if (inner[k] === "{") d++;
        else if (inner[k] === "}") d--;
        else if (inner[k] === "," && d === 0) { parts.push(inner.slice(last, k)); last = k + 1; }
      }
      parts.push(inner.slice(last));
      return parts.flatMap((p) =>
        expandBraces(pattern.slice(0, open) + p + pattern.slice(i + 1)));
    }
  }
  return [pattern]; // unbalanced: treated literally downstream
}

/** Glob (`*`, `**`, `?`, braces) to an anchored RegExp over posix rel paths. */
function workspaceGlobToRegExp(pattern: string): RegExp | null {
  if (/[[\]@+()|\\]/.test(pattern)) return null; // extglob/classes: not modelled
  const alternatives = expandBraces(pattern.replace(/^\.\//, "").replace(/\/$/, ""))
    .map((p) => {
      let re = "";
      for (let i = 0; i < p.length; i++) {
        if (p.startsWith("**/", i)) { re += "(?:[^/]+/)*"; i += 2; }
        else if (p.startsWith("/**", i) && i + 3 === p.length) { re += "(?:/.*)?"; i += 2; }
        else if (p[i] === "*") re += "[^/]*";
        else if (p[i] === "?") re += "[^/]";
        else re += p[i].replace(/[.+^${}()|]/g, "\\$&");
      }
      return re;
    });
  return new RegExp(`^(?:${alternatives.join("|")})$`);
}

/**
 * Member test from pnpm-workspace globs, or null when any glob is not
 * modelled (fail open: every package counts). Negations (`!…`) exclude
 * even when a positive glob matched, matching pnpm.
 */
function workspaceMemberTest(root: string): ((relDir: string) => boolean) | null {
  const globs = pnpmWorkspaceGlobs(root);
  if (globs === null) return null;
  const positive: RegExp[] = [], negative: RegExp[] = [];
  for (const g of globs) {
    const negated = g.startsWith("!");
    const re = workspaceGlobToRegExp(negated ? g.slice(1) : g);
    if (!re) return null;
    (negated ? negative : positive).push(re);
  }
  return (relDir) =>
    positive.some((re) => re.test(relDir)) && !negative.some((re) => re.test(relDir));
}

/**
 * All package.json files under root (monorepo members), depth-capped.
 * When pnpm-workspace.yaml declares `packages:` globs, only matching
 * directories (plus the root, always a member) count — a script that
 * exists only in a non-member `examples/` app must not mask drift in
 * `pnpm -r run …` / `--filter` references.
 */
function collectPackages(root: string, cache?: PkgCache): Pkg[] {
  const isMember = workspaceMemberTest(root);
  const out: Pkg[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.name === "package.json")) {
      const relDir = relative(root, dir).split(sep).join("/");
      if (dir === root || !isMember || isMember(relDir)) {
        const pkg = readPkg(dir, cache);
        if (pkg) out.push(pkg);
      }
    }
    if (depth >= 6) return;
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (e.isDirectory()) walk(join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Turbo task names from `turbo.json` (root and package-level; package keys
 * may be `pkg#task`). Returns null when a turbo config exists but cannot be
 * parsed (JSONC comments etc.) — then turbo tasks are never flagged, since
 * the config we cannot read may define them.
 */
function collectTurboTasks(root: string, packages: Pkg[]): Set<string> | null {
  const tasks = new Set<string>();
  for (const pkg of packages) for (const t of pkg.turboTasks) tasks.add(t);
  const dirs = new Set([root, ...packages.map((p) => p.dir)]);
  for (const dir of dirs) {
    for (const name of ["turbo.json", "turbo.jsonc"]) {
      const path = join(dir, name);
      if (!existsSync(path)) continue;
      try {
        const cfg = JSON.parse(readFileSync(path, "utf8")) as {
          tasks?: Record<string, unknown>; pipeline?: Record<string, unknown>;
        };
        for (const key of [...Object.keys(cfg.tasks ?? {}), ...Object.keys(cfg.pipeline ?? {})])
          tasks.add(key.includes("#") ? key.split("#").pop()! : key);
      } catch { return null; }
    }
  }
  return tasks;
}

interface NxProject { name?: string; dir: string; targets: Set<string>; }

/**
 * Nx projects from `project.json` files, plus workspace-level facts from
 * `nx.json`: `targetDefaults` keys name real targets, while `plugins`
 * infer targets we cannot enumerate — with plugins present, an unknown
 * target is never flagged (inferred targets are exactly where a linter
 * would false-positive). Unparseable nx.json is treated the same way.
 */
function collectNx(root: string): { projects: NxProject[]; knownTargets: Set<string>; hasPlugins: boolean } {
  const projects: NxProject[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.name === "project.json")) {
      try {
        const cfg = JSON.parse(readFileSync(join(dir, "project.json"), "utf8")) as {
          name?: string; targets?: Record<string, unknown>;
        };
        projects.push({ name: cfg.name, dir, targets: new Set(Object.keys(cfg.targets ?? {})) });
      } catch { /* unparseable project config: its targets stay unknown, never guessed */ }
    }
    if (depth >= 6) return;
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (e.isDirectory()) walk(join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  const knownTargets = new Set<string>();
  let hasPlugins = false;
  const nxJson = join(root, "nx.json");
  if (existsSync(nxJson)) {
    try {
      const cfg = JSON.parse(readFileSync(nxJson, "utf8")) as {
        targetDefaults?: Record<string, unknown>; plugins?: unknown[];
      };
      for (const t of Object.keys(cfg.targetDefaults ?? {})) knownTargets.add(t);
      hasPlugins = Array.isArray(cfg.plugins) && cfg.plugins.length > 0;
    } catch { hasPlugins = true; }
  }
  return { projects, knownTargets, hasPlugins };
}

/** Nearest package.json at or above `dir`, not escaping `root`. */
function nearestPkg(root: string, dir: string, cache?: PkgCache): Pkg | null {
  let cur = resolve(dir);
  for (;;) {
    const pkg = readPkg(cur, cache);
    if (pkg) return pkg;
    if (cur === root) return null;
    const parent = dirname(cur);
    if (parent === cur || !cur.startsWith(root)) return null;
    cur = parent;
  }
}

/**
 * Suffix index of every path in the repo (files and directories), for
 * `missing-path`: rule files routinely reference paths relative to the
 * directory under discussion (`vs/workbench/browser/`, bare `interface.ts`
 * under a `src/` heading), not relative to the rule file or root. A
 * reference that exists *somewhere* in the repo is not drift; one that
 * exists nowhere is. Fixture/snapshot paths only satisfy references that
 * themselves point into fixtures, so a deleted real file is not masked by
 * a test fixture with the same suffix.
 */
const FIXTURE_SEGMENTS = new Set(["__fixtures__", "__snapshots__", "fixtures"]);

interface PathIndex {
  suffix: Map<string, number>;
  /** Every repo-relative path seen (files and directories). */
  paths: Set<string>;
  /** True when the inventory hit its cap: moved-file heuristics disable. */
  truncated: boolean;
}

function buildPathIndex(root: string): PathIndex {
  const index = new Map<string, number>(); // suffix -> 1 = real path, 2 = fixture path
  const paths = new Set<string>();
  let truncated = false;
  const seen = new Set<string>();
  // Bound memory on huge monorepos: past the cap, new suffixes are not
  // indexed (missing-path may warn where it would have passed — it is
  // warn-only; dead-link checks are exact and unaffected).
  const MAX_INDEX_ENTRIES = 2_000_000;
  const add = (rel: string): void => {
    // The full-path inventory feeds rename suggestions; cap it well below
    // the suffix cap and mark truncation so heuristics fail silent, not wrong.
    if (paths.size < 300_000) paths.add(rel);
    else truncated = true;
    if (index.size >= MAX_INDEX_ENTRIES) return;
    const segs = rel.split("/");
    const flag = segs.some((s) => FIXTURE_SEGMENTS.has(s)) ? 2 : 1;
    for (let i = Math.max(0, segs.length - 8); i < segs.length; i++) {
      const suffix = segs.slice(i).join("/");
      index.set(suffix, (index.get(suffix) ?? 0) | flag);
      // References are NFC-normalised; a file stored NFD (macOS-created)
      // must still satisfy them on a byte-exact filesystem (Linux CI).
      const nfc = suffix.normalize("NFC");
      if (nfc !== suffix) index.set(nfc, (index.get(nfc) ?? 0) | flag);
    }
  };
  const walk = (dir: string): void => {
    let real: string;
    try { real = realpathSync(dir); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      add(relative(root, join(dir, e.name)).split(sep).join("/"));
      // Dirent.isDirectory() is false for symlinks: symlinked dirs are not
      // followed into the index (cycle/escape safety); exact checks still see them.
      if (e.isDirectory()) walk(join(dir, e.name));
    }
  };
  walk(root);
  return { suffix: index, paths, truncated };
}

// ------------------------------------------------------- rename suggestions
//
// A dead reference is far more actionable when it says where the file
// went. Three evidence tiers, strongest first, and only ever ONE
// candidate — ambiguity means silence, not a guess list:
//   1. git-rename: git recorded old -> new (CLI collects, library parses).
//      This is the only tier `--fix` may rewrite.
//   2. moved-file: exactly one non-fixture file in the repo has that
//      basename. Suggestion only.
//   3. same-stem: exactly one file in the same directory shares the stem
//      (`foo.js` cited, `foo.ts` on disk). Suggestion only.

/** Normalise to a clean repo-relative posix path, or null if it escapes. */
function cleanRepoPath(p: string): string | null {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}

/**
 * Parse `git log/diff --name-status -M` rename lines, newest first
 * (working-tree renames before history), into old -> current path.
 * Chains resolve through newer renames (`A->B` then `B->C` gives
 * `A->C`); when a path was recreated and renamed again, the newest
 * rename wins and older ones are ignored. Copies are not renames (the
 * original still exists). Quoted paths (git quotes non-ASCII/control
 * characters in this format) are skipped rather than misparsed.
 */
export function parseGitRenames(lines: Iterable<string>): Map<string, string> {
  const renames = new Map<string, string>();
  const resolveChain = (p: string): string => {
    const seen = new Set<string>();
    let cur = p;
    while (renames.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = renames.get(cur)!;
    }
    return cur;
  };
  for (const line of lines) {
    const m = /^R\d*\t([^\t]+)\t([^\t]+)$/.exec(line.trimEnd());
    if (!m) continue;
    if (m[1].startsWith('"') || m[2].startsWith('"')) continue;
    const oldPath = cleanRepoPath(m[1]);
    const newPath = cleanRepoPath(m[2]);
    if (!oldPath || !newPath || oldPath === newPath) continue;
    if (renames.has(oldPath)) continue; // newest rename of this path wins
    const target = resolveChain(newPath);
    if (target !== oldPath) renames.set(oldPath, target);
  }
  return renames;
}

/** Directory part of a repo-relative posix path ("" at the root). */
function posixDir(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

/** Posix relative path from a repo-relative directory to a repo path. */
function relativePosix(fromDir: string, target: string): string {
  const from = fromDir ? fromDir.split("/") : [];
  const to = target.split("/");
  let common = 0;
  while (common < from.length && common < to.length && from[common] === to[common])
    common++;
  return [...Array(from.length - common).fill(".."), ...to.slice(common)].join("/");
}

// ---------------------------------------------------------------- lint

const DEFAULT_SEVERITY: Record<RuleId, Severity> = {
  "dead-link": "error", "missing-script": "error", "missing-path": "warn",
  "unreadable-file": "error",
  // Structural/budget rules are warnings by default: they are objective
  // facts (bytes, shadowing, verbatim duplication, opposite directives),
  // but a team may have raised its byte budget or overridden on purpose.
  // Zero-config adoption must not turn CI red on day one.
  "oversized-instructions": "warn", "token-budget": "warn",
  "shadowed-rule-file": "warn", "conflicting-directive": "warn",
  "duplicate-instructions": "warn",
};

/** Codex default `project_doc_max_bytes`: one 32 KiB budget shared by the
 *  AGENTS.md chain from repo root down to the working directory. */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32 * 1024;
/** Default per-file estimated-token budget (`token-budget`). */
export const DEFAULT_MAX_RULE_FILE_TOKENS = 4000;

/**
 * Rough token estimate for budget warnings — NOT a tokenizer. CJK
 * characters count ~1 token each; everything else ~4 chars/token
 * (English/code average). Good enough to say "this file costs roughly
 * N tokens every turn"; never used for billing-grade claims.
 */
export function estimateTokens(content: string): number {
  let cjk = 0;
  for (const ch of content)
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch)) cjk++;
  return cjk + Math.ceil((content.length - cjk) / 4);
}

interface RuleContent { rel: string; dir: string; name: string; content: string; bytes: number }
interface Directive { line: number; value: string }
interface Directives {
  pkgPositive: Directive[]; pkgNegative: Directive[];
  required: Map<string, number>; forbidden: Map<string, number>;
}

/**
 * Narrow, structural directive extraction for `conflicting-directive`.
 * Only two objective shapes: package-manager slots ("use pnpm",
 * "package manager: pnpm", "never use npm") and polarity around an exact
 * backticked token ("never run `npm test`" vs "always run `npm test`").
 * No semantic/LLM judgement — if it cannot be pointed at two lines, it
 * is not reported.
 */
function extractDirectives(content: string): Directives {
  const out: Directives = { pkgPositive: [], pkgNegative: [], required: new Map(), forbidden: new Map() };
  const lines = normalizeContent(content).split("\n");
  let fence: string | null = null;
  const comments: CommentState = { inComment: false };
  lines.forEach((raw, i) => {
    const line = i + 1;
    const startedInComment = comments.inComment;
    const fenceMatch = startedInComment ? null : raw.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) { fence = fence === null ? fenceMatch[1][0] : null; return; }
    if (fence !== null) return;
    // Commented-out directives are retired, not conflicts; a drift-ignore
    // marker buried inside a multi-line comment does not count either.
    if (driftMarkerText(raw, startedInComment).includes("drift-ignore")) {
      blankHtmlComments(raw, comments);
      return;
    }
    const text = blankHtmlComments(raw, comments).replace(/~~[^~]*~~/g, " ");
    const neg = text.match(/\b(?:never|do not|don't|must not|avoid|forbidden)\b[^.\n]{0,40}?\b(?:use\s+|using\s+)?(npm|pnpm|yarn|bun)\b/i);
    if (neg) out.pkgNegative.push({ line, value: neg[1].toLowerCase() });
    // Positive slot is independent: "Use pnpm. Never run npm test." carries
    // both. A "use X" immediately governed by a negation is not positive.
    for (const pos of text.matchAll(/\b(?:use|using|prefer|package manager(?:\s+is)?\s*[:：]?)\s+`?(npm|pnpm|yarn|bun)`?\b/gi)) {
      const before = text.slice(Math.max(0, pos.index - 24), pos.index);
      if (/\b(?:never|do not|don't|must not|avoid|forbidden|not)\b[^.]*$/i.test(before)) continue;
      out.pkgPositive.push({ line, value: pos[1].toLowerCase() });
      break;
    }
    const slot = text.match(/^\s*(?:[-*]\s*)?(?:package manager|包管理器)\s*[:：]\s*`?(npm|pnpm|yarn|bun)`?/i);
    if (slot && !out.pkgPositive.some((x) => x.line === line))
      out.pkgPositive.push({ line, value: slot[1].toLowerCase() });
    const polarity = /\b(?:never|do not|don't|must not|avoid|forbidden)\b/i.test(text) ? out.forbidden
      : /\b(?:always|must|required)\b/i.test(text) ? out.required : null;
    if (polarity)
      for (const m of text.matchAll(/`([^`]{3,80})`/g)) {
        const token = m[1].trim().toLowerCase().replace(/\s+/g, " ");
        if (token && !polarity.has(token)) polarity.set(token, line);
      }
  });
  return out;
}

/** Normalised long lines for verbatim-duplication detection. */
function longLines(content: string): Map<string, number> {
  const out = new Map<string, number>();
  normalizeContent(content).split("\n").forEach((raw, i) => {
    const norm = raw.trim().replace(/\s+/g, " ");
    if (norm.length < 40) return;
    if (norm.startsWith("<!-- Generated by drift-linter")) return;
    if (/^[|:\-\s]+$/.test(norm) || norm.startsWith("```") || norm.startsWith("~~~")) return;
    if (!out.has(norm)) out.set(norm, i + 1);
  });
  return out;
}

export function lintRepo(rootInput: string, options: LintOptions = {}): LintResult {
  const root = resolve(rootInput);
  if (!existsSync(root)) throw new ConfigError(`path does not exist: ${root}`);
  // Linting a file path used to silently report "0 rule files, OK".
  let rootStat;
  try { rootStat = statSync(root); } catch (e) {
    throw new ConfigError(`cannot stat ${root}: ${(e as Error).message}`);
  }
  if (!rootStat.isDirectory()) throw new ConfigError(`path is not a directory: ${root}`);
  const config = loadConfig(root, options);
  const files = findRuleFiles(root, config);
  // One package.json cache per lint run: script resolution otherwise
  // re-reads and re-parses the same files for every reference.
  const pkgCache: PkgCache = new Map();
  const packages = collectPackages(root, pkgCache);
  const rootPkg = packages.find((p) => p.dir === root) ?? null;
  const diagnostics: Diagnostic[] = [];

  const severityFor = (rule: RuleId): Severity | "off" =>
    config.severity?.[rule] ?? DEFAULT_SEVERITY[rule];
  const ignoredRef = (value: string): boolean =>
    (config.ignoreReferences ?? []).some((x) => x === value || x === `script:${value}`);

  // Lazily collected task-runner facts (only repos that reference them pay).
  let turboTasks: Set<string> | null | undefined;
  let nxInfo: ReturnType<typeof collectNx> | undefined;

  const scriptExists = (ref: Reference, ruleDir: string): boolean | null => {
    // Returns null when the reference cannot be resolved confidently (never flag).
    const scope = ref.scope ?? { type: "default" as const };
    const has = (pkgs: Array<Pkg | null>): boolean | null => {
      const real = pkgs.filter((p): p is Pkg => p !== null);
      if (!real.length) return null;
      // Run-less form (`pnpm tsx`) may invoke a dependency binary, not a script.
      return real.some((p) => p.scripts.has(ref.value) || (ref.runless && p.bins.has(ref.value)));
    };
    if (ref.runner === "turbo") {
      turboTasks ??= collectTurboTasks(root, packages);
      if (turboTasks === null) return null; // unreadable turbo config may define it
      if (turboTasks.has(ref.value)) return true;
      // Otherwise the task must be a package script in scope: every package
      // for `turbo run x`, exactly the filtered ones for `--filter`.
      if (scope.type === "package") {
        const names = scope.targets ?? [scope.target];
        const matched = packages.filter((p) => p.name !== undefined && names.some((n) =>
          p.name === n || n.replace(/^\.\.\./, "").replace(/\^?\.\.\.$/, "") === p.name));
        return matched.length ? has(matched) : null; // unknown filter selector: do not guess
      }
      return has(packages);
    }
    if (ref.runner === "nx") {
      nxInfo ??= collectNx(root);
      if (nxInfo.knownTargets.has(ref.value)) return true;
      const projectTargets = (names: string[] | null): boolean | null => {
        const projs = nxInfo!.projects.filter((p) => names === null || (p.name !== undefined && names.includes(p.name)));
        const pkgs = packages.filter((p) => names === null || (p.name !== undefined && names.includes(p.name)));
        if (!projs.length && !pkgs.length) return null; // unknown project: do not guess
        const found = projs.some((p) => p.targets.has(ref.value)) ||
          pkgs.some((p) => p.nxTargets.has(ref.value) || p.scripts.has(ref.value));
        if (found) return true;
        // Nx plugins infer targets (build/test/lint from config files);
        // an unlisted target may be inferred, so never flag it then.
        return nxInfo!.hasPlugins ? null : false;
      };
      return scope.type === "package"
        ? projectTargets(scope.targets ?? [scope.target])
        : projectTargets(null);
    }
    switch (scope.type) {
      case "fanout": return has(packages);
      case "package": {
        // pnpm dependency-graph selectors: "...pkg" (pkg + dependents),
        // "pkg..." (pkg + dependencies), "pkg^..." — the named package's
        // scripts are the contract either way.
        const target = scope.target.replace(/^\.\.\./, "").replace(/\^?\.\.\.$/, "");
        const byName = packages.filter((p) => p.name === target);
        if (byName.length) return has(byName);
        if (!target.startsWith("@") && (target.startsWith(".") || existsSync(resolve(root, target)))) {
          // path selector, e.g. pnpm --filter ./packages/web (scoped names contain "/" too)
          const dir = resolve(root, target);
          return has([readPkg(dir, pkgCache) ?? nearestPkg(root, dir, pkgCache)]);
        }
        return null; // unknown workspace selector: do not guess
      }
      case "dir": {
        if (scope.dir.includes("$") || scope.dir.startsWith("~") || scope.dir.startsWith("/")) return null;
        const dir = existsSync(resolve(ruleDir, scope.dir)) ? resolve(ruleDir, scope.dir) : resolve(root, scope.dir);
        return has([readPkg(dir, pkgCache) ?? nearestPkg(root, dir, pkgCache)]); // targeted: no root fallback (would mask drift)
      }
      default: {
        const nearest = nearestPkg(root, ruleDir, pkgCache);
        const direct = has([nearest, rootPkg]);
        if (direct !== false) return direct;
        // Package-level commands are routinely documented in the root rules
        // ("run these from within a package directory: pnpm build:watch").
        // Fall back to packages under the nearest package's subtree — for a
        // root rule file that is the whole workspace; for a package's own
        // rules it does not let a sibling package mask drift.
        const base = nearest?.dir ?? root;
        return has(packages.filter((p) => p.dir === base || p.dir.startsWith(base + sep)));
      }
    }
  };

  let pathIndex: PathIndex | null = null;
  const getPathIndex = (): PathIndex => (pathIndex ??= buildPathIndex(root));
  const existsSomewhere = (clean: string): boolean => {
    const suffixIndex = getPathIndex().suffix;
    const wantFixture = clean.split("/").some((s) => FIXTURE_SEGMENTS.has(s));
    const variants = [clean];
    if (!PATH_EXT.test(clean)) {
      // Extensionless import (`./generate-auth-url`) and directory index.
      for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md"])
        variants.push(clean + ext, `${clean}/index${ext}`);
    }
    if (/\.(js|mjs|cjs)$/.test(clean))
      // Docs cite the compiled name; the source is .ts (`workbench.desktop.main.js`).
      for (const ext of [".ts", ".tsx", ".mts"]) variants.push(clean.replace(/\.(js|mjs|cjs)$/, ext));
    return variants.some((v) => {
      const flags = suffixIndex.get(v) ?? 0;
      return wantFixture ? flags !== 0 : (flags & 1) !== 0;
    });
  };

  // Rename suggestions for dead references (see tiers above). The rename
  // map is normalised once; directory renames are inferred only from a
  // unanimous set of >= 2 same-basename file renames sharing old/new dirs.
  const renameMap = new Map<string, string>();
  if (options.renames) {
    const entries = options.renames instanceof Map
      ? options.renames.entries() : Object.entries(options.renames);
    for (const [oldP, newP] of entries) {
      const o = cleanRepoPath(oldP);
      const n = cleanRepoPath(newP);
      if (o && n && o !== n && !renameMap.has(o)) renameMap.set(o, n);
    }
  }
  const dirRenames = new Map<string, string>();
  {
    const votes = new Map<string, Map<string, number>>();
    for (const [o, n] of renameMap) {
      if (basename(o) !== basename(n)) continue;
      const od = posixDir(o);
      const nd = posixDir(n);
      if (!od || od === nd) continue;
      const byNew = votes.get(od) ?? new Map<string, number>();
      byNew.set(nd, (byNew.get(nd) ?? 0) + 1);
      votes.set(od, byNew);
    }
    for (const [od, byNew] of votes)
      if (byNew.size === 1) {
        const [[nd, count]] = [...byNew];
        if (count >= 2) dirRenames.set(od, nd);
      }
  }
  const GENERIC_BASENAMES = new Set([
    "index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs",
    "main.ts", "main.js", "main.py", "main.go", "main.rs",
    "readme.md", "package.json", "__init__.py", "mod.rs", "lib.rs",
  ]);
  // Lazily built basename / (dir, stem) indexes so each dead reference
  // is a map lookup, not a full inventory scan.
  let heuristicIndex: { byBasename: Map<string, string[]>; byDirStem: Map<string, string[]> } | null = null;
  const getHeuristicIndex = () => {
    if (heuristicIndex) return heuristicIndex;
    const byBasename = new Map<string, string[]>();
    const byDirStem = new Map<string, string[]>();
    for (const p of getPathIndex().paths) {
      if (p.split("/").some((seg) => FIXTURE_SEGMENTS.has(seg))) continue;
      const base = basename(p);
      byBasename.set(base, [...(byBasename.get(base) ?? []), p]);
      const dot = base.lastIndexOf(".");
      if (dot > 0) {
        const key = `${posixDir(p)}\0${base.slice(0, dot)}`;
        byDirStem.set(key, [...(byDirStem.get(key) ?? []), p]);
      }
    }
    heuristicIndex = { byBasename, byDirStem };
    return heuristicIndex;
  };
  interface Suggestion { target: string; source: NonNullable<Diagnostic["suggestionSource"]>; fix?: string }
  const suggestionFor = (relFile: string, refValue: string): Suggestion | null => {
    const ruleDir = posixDir(relFile);
    const trailingSlash = refValue.endsWith("/") ? "/" : "";
    // Candidate repo paths the reference may mean, with the style a fix
    // must preserve: root-relative as written, or rule-file-relative.
    const candidates: Array<{ path: string; style: "root" | "relative" }> = [];
    const seenCand = new Set<string>();
    const addCand = (path: string | null, style: "root" | "relative"): void => {
      if (path && !seenCand.has(`${style}:${path}`)) {
        seenCand.add(`${style}:${path}`);
        candidates.push({ path, style });
      }
    };
    if (/^(\.\/|\.\.\/)/.test(refValue)) {
      addCand(cleanRepoPath(ruleDir ? `${ruleDir}/${refValue}` : refValue), "relative");
    } else {
      addCand(cleanRepoPath(refValue), "root");
      if (ruleDir) addCand(cleanRepoPath(`${ruleDir}/${refValue}`), "relative");
    }
    const fixText = (target: string, style: "root" | "relative"): string => {
      if (style === "root") return target + trailingSlash;
      const rel = relativePosix(ruleDir, target);
      const prefix = refValue.startsWith("./") && !rel.startsWith("..") ? "./" : "";
      return prefix + rel + trailingSlash;
    };
    const targetExists = (t: string): boolean => existsSync(join(root, t));

    // Tier 1: git-recorded rename (exact file, or unanimous directory).
    for (const cand of candidates) {
      const direct = renameMap.get(cand.path);
      if (direct && targetExists(direct))
        return { target: direct, source: "git-rename", fix: fixText(direct, cand.style) };
      for (const [od, nd] of dirRenames) {
        if (cand.path !== od && !cand.path.startsWith(od + "/")) continue;
        const target = nd + cand.path.slice(od.length);
        if (targetExists(target))
          return { target, source: "git-rename", fix: fixText(target, cand.style) };
      }
    }
    // Heuristic tiers need a complete inventory; a truncated one could
    // hide the second candidate that makes a guess ambiguous.
    if (getPathIndex().truncated) return null;
    const heuristics = getHeuristicIndex();
    for (const cand of candidates) {
      const base = basename(cand.path);
      // Tier 2: unique same-basename file elsewhere (not generic names,
      // not fixtures, and the reference must have a directory part —
      // a bare `foo.ts` that exists nowhere is not evidence of a move).
      if (cand.path.includes("/") && !GENERIC_BASENAMES.has(base.toLowerCase())) {
        const matches = (heuristics.byBasename.get(base) ?? [])
          .filter((p) => p !== cand.path);
        if (matches.length === 1)
          return { target: matches[0], source: "moved-file" };
        if (matches.length > 1) continue;
      }
      // Tier 3: same directory, same stem, different extension.
      const dot = base.lastIndexOf(".");
      if (dot > 0) {
        const stem = base.slice(0, dot);
        const dir = posixDir(cand.path);
        const matches = (heuristics.byDirStem.get(`${dir}\0${stem}`) ?? [])
          .filter((p) => p !== cand.path);
        if (matches.length === 1)
          return { target: matches[0], source: "same-stem" };
      }
    }
    return null;
  };
  const ownSlug = ownRepoSlug(root, rootPkg);
  const ruleContents: RuleContent[] = [];

  for (const file of files) {
    const rel = relative(root, file).split(sep).join("/");
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch (e) {
      // One unreadable rule file (EACCES, dangling symlink target, race)
      // must not abort the whole lint and lose every other result.
      const sev = severityFor("unreadable-file");
      if (sev !== "off")
        diagnostics.push({ file: rel, line: 1, rule: "unreadable-file", severity: sev,
          message: `Rule file could not be read: ${(e as Error).message}`, reference: rel });
      continue;
    }
    ruleContents.push({
      rel, dir: relative(root, dirname(file)).split(sep).join("/"),
      name: basename(file), content, bytes: Buffer.byteLength(content, "utf8"),
    });
    for (const ref of extractReferences(content)) {
      if (ignoredRef(ref.value)) continue;
      if (ref.kind === "script") {
        if ((config.ignoreScripts ?? []).includes(ref.value)) continue;
        const rule: RuleId = "missing-script";
        const sev = severityFor(rule);
        if (sev === "off") continue;
        if (scriptExists(ref, dirname(file)) === false)
          diagnostics.push({ file: rel, line: ref.line, rule, severity: sev,
            message: ref.runner === "turbo"
              ? `Turbo task "${ref.value}" is not defined in turbo.json or any in-scope package.json scripts`
              : ref.runner === "nx"
                ? `Nx target "${ref.value}" is not defined in the relevant project.json / package.json`
                : `Script "${ref.value}" is not defined in the relevant package.json`,
            reference: ref.value });
      } else {
        if (matchesAny(config.ignorePaths, ref.value)) continue;
        if (ownSlug && ref.value === ownSlug) continue; // `vercel/next.js` naming this repo
        const rule: RuleId = ref.kind === "link" ? "dead-link" : "missing-path";
        const sev = severityFor(rule);
        if (sev === "off") continue;
        const candidates = [resolve(dirname(file), ref.value), resolve(root, ref.value)];
        // Same path in NFD form: the file may be stored decomposed even
        // though the (NFC-normalised) reference is composed.
        if (candidates.some((c) => existsSync(c) || existsSync(c.normalize("NFD")))) continue;
        const clean = ref.value.replace(/\/$/, "").replace(/^(\.\/|\.\.\/)+/, "");
        // References escaping the repo root point at a sibling checkout
        // (`../../../vscode-tools/...`) — not this repo's contract. Unless
        // the target exists inside the repo, which smells like one `../` too many.
        const escapesRoot = !candidates[0].startsWith(root + sep) && candidates[0] !== root;
        if (escapesRoot && !existsSomewhere(clean)) continue;
        // missing-path (warn) means "exists nowhere in the repo": references
        // are usually relative to the directory under discussion. dead-link
        // (error) stays strict — Markdown links have defined semantics.
        if (ref.kind === "path" && existsSomewhere(clean)) continue;
        // Multi-segment slash tokens with no extension whose first segment is
        // not a root entry are prose/imports/refs (input/output, next/link,
        // origin/main, actions/checkout), not root-relative paths.
        const cleanNoSlash = clean.replace(/\/$/, "");
        if (!PATH_EXT.test(cleanNoSlash) && cleanNoSlash.includes("/")) {
          const first = cleanNoSlash.split("/")[0];
          if (!existsSync(join(root, first))) continue;
        }
        const suggestion = suggestionFor(rel, ref.value);
        diagnostics.push({ file: rel, line: ref.line, rule, severity: sev,
          message: `Referenced path "${ref.value}" does not exist` + (suggestion
            ? suggestion.source === "git-rename"
              ? ` — git history shows it moved to "${suggestion.target}" (run with --fix to update)`
              : suggestion.source === "moved-file"
                ? ` — a file with that name exists at "${suggestion.target}" (moved?)`
                : ` — a same-stem file exists at "${suggestion.target}"`
            : ""),
          reference: ref.value,
          ...(suggestion ? {
            suggestion: suggestion.target,
            suggestionSource: suggestion.source,
            ...(suggestion.fix && suggestion.fix !== ref.value
              ? { fix: suggestion.fix } : {}),
          } : {}) });
      }
    }
  }

  // ------------------------------------------------ structural rules
  // Objective, line-pointable facts only; all warn by default (see
  // DEFAULT_SEVERITY). Families inherit root -> nested: AGENTS.md
  // (AGENTS.override.md wins its directory, Codex semantics), CLAUDE.md,
  // GEMINI.md.
  const push = (rule: RuleId, file: string, line: number, message: string, reference: string): void => {
    const sev = severityFor(rule);
    if (sev !== "off") diagnostics.push({ file, line, rule, severity: sev, message, reference });
  };
  const familyOf = (name: string): string | null =>
    name === "AGENTS.md" || name === "AGENTS.override.md" ? "AGENTS.md"
    : name === "CLAUDE.md" || name === "GEMINI.md" ? name : null;
  const byDirFamily = new Map<string, RuleContent[]>();
  for (const rc of ruleContents) {
    const fam = familyOf(rc.name);
    if (!fam) continue;
    const key = `${fam}\0${rc.dir}`;
    byDirFamily.set(key, [...(byDirFamily.get(key) ?? []), rc]);
  }
  // Effective file per (family, dir): override shadows AGENTS.md.
  const effective = new Map<string, RuleContent>();
  for (const [key, group] of byDirFamily) {
    const winner = group.find((g) => g.name === "AGENTS.override.md") ?? group[0];
    effective.set(key, winner);
    const shadowed = group.find((g) => g.name === "AGENTS.md" && winner.name === "AGENTS.override.md");
    if (shadowed)
      push("shadowed-rule-file", shadowed.rel, 1,
        `AGENTS.md is shadowed by AGENTS.override.md in the same directory: Codex reads the override only, so this file never reaches the agent`,
        "AGENTS.override.md");
  }
  const ancestorsOf = (rc: RuleContent): RuleContent[] => {
    const fam = familyOf(rc.name)!;
    const segs = rc.dir === "" ? [] : rc.dir.split("/");
    const chain: RuleContent[] = [];
    for (let i = 0; i < segs.length; i++) {
      const hit = effective.get(`${fam}\0${segs.slice(0, i).join("/")}`);
      if (hit) chain.push(hit);
    }
    return chain;
  };
  const maxBytes = config.maxInstructionBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES;
  const maxTokens = config.maxRuleFileTokens ?? DEFAULT_MAX_RULE_FILE_TOKENS;
  const oversizedFiles = new Set<string>();
  for (const rc of effective.values()) {
    if (familyOf(rc.name) !== "AGENTS.md" || maxBytes === 0) continue;
    const chain = [...ancestorsOf(rc), rc];
    const total = chain.reduce((n, c) => n + c.bytes, 0);
    const parentTotal = total - rc.bytes;
    // Report only where the chain first crosses the budget: one warning
    // per branch, not one per nested file under an already-oversized root.
    if (total > maxBytes && parentTotal <= maxBytes) {
      oversizedFiles.add(rc.rel);
      push("oversized-instructions", rc.rel, 1,
        `AGENTS.md chain (${chain.map((c) => c.rel).join(" + ")}) is ${total} bytes, over the ${maxBytes}-byte instruction budget (Codex default project_doc_max_bytes is ${DEFAULT_MAX_INSTRUCTION_BYTES}): past the budget the tail is truncated and deeper files can be dropped entirely. Trim, move detail into nested files, or raise project_doc_max_bytes (and maxInstructionBytes here to match)`,
        `${total} bytes`);
    }
  }
  if (maxTokens > 0)
    for (const rc of ruleContents) {
      if (oversizedFiles.has(rc.rel)) continue; // one budget warning per file
      const est = estimateTokens(rc.content);
      if (est > maxTokens)
        push("token-budget", rc.rel, 1,
          `Rule file is ~${est} estimated tokens (budget ${maxTokens}): it is paid on every agent turn. Trim it, or raise maxRuleFileTokens if the cost is deliberate`,
          `~${est} tokens`);
    }
  for (const rc of effective.values()) {
    const chain = ancestorsOf(rc);
    const parent = chain[chain.length - 1];
    if (!parent) continue;
    const child = extractDirectives(rc.content);
    const par = extractDirectives(parent.content);
    const seen = new Set<string>();
    const conflict = (line: number, ref: string, msg: string): void => {
      if (seen.has(ref)) return;
      seen.add(ref);
      push("conflicting-directive", rc.rel, line, msg, ref);
    };
    for (const c of child.pkgPositive) {
      const pPos = par.pkgPositive.find((x) => x.value !== c.value);
      if (pPos)
        conflict(c.line, `package-manager:${c.value}`,
          `Package manager conflict: this file says use ${c.value}, but ${parent.rel}:${pPos.line} says use ${pPos.value}. The nested file wins for its subtree — if that override is intentional, suppress with <!-- drift-ignore -->`);
      const pNeg = par.pkgNegative.find((x) => x.value === c.value);
      if (pNeg)
        conflict(c.line, `package-manager:${c.value}`,
          `Package manager conflict: this file says use ${c.value}, but ${parent.rel}:${pNeg.line} says never use ${c.value}. The nested file wins for its subtree — if that override is intentional, suppress with <!-- drift-ignore -->`);
    }
    for (const [token, line] of child.required) {
      const pLine = par.forbidden.get(token);
      if (pLine !== undefined)
        conflict(line, token,
          `Directive conflict: this file requires \`${token}\`, but ${parent.rel}:${pLine} forbids it. The nested file wins for its subtree — if that override is intentional, suppress with <!-- drift-ignore -->`);
    }
    for (const [token, line] of child.forbidden) {
      const pLine = par.required.get(token);
      if (pLine !== undefined)
        conflict(line, token,
          `Directive conflict: this file forbids \`${token}\`, but ${parent.rel}:${pLine} requires it. The nested file wins for its subtree — if that override is intentional, suppress with <!-- drift-ignore -->`);
    }
    // Verbatim duplication of ancestor lines burns the shared byte/token
    // budget twice for zero new information.
    const parentLines = new Set<string>();
    for (const anc of chain) for (const l of longLines(anc.content).keys()) parentLines.add(l);
    const dup = [...longLines(rc.content)].filter(([l]) => parentLines.has(l));
    const dupBytes = dup.reduce((n, [l]) => n + Buffer.byteLength(l, "utf8"), 0);
    if (dup.length >= 5 && dupBytes >= 400)
      push("duplicate-instructions", rc.rel, dup[0][1],
        `${dup.length} long lines (~${dupBytes} bytes) are copied verbatim from ancestor rule files (${chain.map((c) => c.rel).join(", ")}): the agent already receives them via inheritance, so they only burn budget. Delete the copies`,
        `${dup.length} duplicated lines`);
  }
  diagnostics.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { diagnostics, filesChecked: files.length };
}

export function formatText(result: LintResult): string {
  if (!result.diagnostics.length)
    return `drift-linter: OK (${result.filesChecked} rule file(s) checked, no drift)`;
  const lines = result.diagnostics.map(
    (d) => `${d.file}:${d.line}  ${d.severity}  ${d.rule}  ${d.message}`);
  lines.push(`\n${result.diagnostics.length} problem(s) in ${result.filesChecked} rule file(s)`);
  return lines.join("\n");
}

// ------------------------------------------------------------------- fixes

export interface AppliedFix {
  file: string; line: number; from: string; to: string;
  /** Occurrences rewritten on that line. */
  replacements: number;
}
export interface SkippedFix {
  file: string; line: number; from: string; reason: string;
}
export interface FixOutcome { applied: AppliedFix[]; skipped: SkippedFix[] }

/**
 * Rewrite git-confirmed renamed references in place (CLI `--fix`).
 * Deliberately narrow, because it edits the user's rule files:
 * - only diagnostics carrying `fix` (git-rename tier; heuristics never do);
 * - only the diagnostic's own line, only whole-path occurrences of the
 *   reference (a longer path merely containing it is untouched);
 * - symlinked rule files are refused (the real file may live elsewhere),
 *   as are paths escaping the root and lines that no longer contain the
 *   reference (stale result — re-lint instead of guessing).
 * Everything else in the file is byte-identical.
 */
export function applyFixes(rootInput: string, result: LintResult): FixOutcome {
  const root = resolve(rootInput);
  const applied: AppliedFix[] = [];
  const skipped: SkippedFix[] = [];
  const byFile = new Map<string, Diagnostic[]>();
  const seen = new Set<string>();
  for (const d of result.diagnostics) {
    if (!d.fix || d.fix === d.reference) continue;
    const key = `${d.file}\0${d.line}\0${d.reference}\0${d.fix}`;
    if (seen.has(key)) continue;
    seen.add(key);
    byFile.set(d.file, [...(byFile.get(d.file) ?? []), d]);
  }
  // Whole-path boundaries: `src/old.ts.bak` and `x/src/old.ts` contain
  // the reference but are different paths; `src/old.ts.` (sentence end)
  // and `src/old.ts:12` (line cite) are the reference itself.
  const blocksBefore = (line: string, hit: number): boolean => {
    if (hit === 0) return false;
    const c = line[hit - 1];
    if (/[A-Za-z0-9_/-]/.test(c)) return true;
    return c === "." && hit > 1 && /[A-Za-z0-9_-]/.test(line[hit - 2]);
  };
  const blocksAfter = (line: string, end: number): boolean => {
    if (end >= line.length) return false;
    const c = line[end];
    if (/[A-Za-z0-9_/-]/.test(c)) return true;
    return c === "." && end + 1 < line.length && /[A-Za-z0-9_-]/.test(line[end + 1]);
  };
  for (const [file, diags] of byFile) {
    const skipAll = (reason: string): void => {
      for (const d of diags)
        skipped.push({ file, line: d.line, from: d.reference, reason });
    };
    const clean = cleanRepoPath(file);
    if (!clean || clean !== file.replace(/\\/g, "/")) {
      skipAll("rule file path escapes the lint root");
      continue;
    }
    const abs = join(root, clean);
    let content: string;
    try {
      if (lstatSync(abs).isSymbolicLink()) {
        skipAll("rule file is a symlink; fix the real file instead");
        continue;
      }
      content = readFileSync(abs, "utf8");
    } catch (e) {
      skipAll(`cannot read rule file: ${(e as Error).message}`);
      continue;
    }
    const lines = content.split("\n");
    let changed = false;
    for (const d of diags) {
      const idx = d.line - 1;
      if (idx < 0 || idx >= lines.length) {
        skipped.push({ file, line: d.line, from: d.reference,
          reason: "line is out of range (stale result; re-run the linter)" });
        continue;
      }
      const line = lines[idx];
      let out = "";
      let replacements = 0;
      let at = 0;
      for (;;) {
        const hit = line.indexOf(d.reference, at);
        if (hit < 0) break;
        if (blocksBefore(line, hit) || blocksAfter(line, hit + d.reference.length)) {
          out += line.slice(at, hit + 1);
          at = hit + 1;
          continue;
        }
        out += line.slice(at, hit) + d.fix;
        at = hit + d.reference.length;
        replacements++;
      }
      out += line.slice(at);
      if (!replacements) {
        skipped.push({ file, line: d.line, from: d.reference,
          reason: "reference no longer on that line (stale result; re-run the linter)" });
        continue;
      }
      lines[idx] = out;
      changed = true;
      applied.push({ file, line: d.line, from: d.reference, to: d.fix!, replacements });
    }
    if (changed) writeFileSync(abs, lines.join("\n"));
  }
  applied.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  skipped.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { applied, skipped };
}

const RULE_METADATA: Record<RuleId, { name: string; short: string; help: string }> = {
  "dead-link": { name: "DeadLink", short: "Markdown link target does not exist", help: "Fix the link target or remove the link; relative links are resolved against the rule file and the repo root." },
  "missing-script": { name: "MissingScript", short: "Referenced package script is not defined", help: "Define the script in the relevant package.json or update the rule file to the renamed script." },
  "missing-path": { name: "MissingPath", short: "Referenced path exists nowhere in the repo", help: "Update the path, or suppress with <!-- drift-ignore --> / ignorePaths if it is an example or a file users create." },
  "unreadable-file": { name: "UnreadableFile", short: "Rule file could not be read", help: "Check file permissions and symlink targets." },
  "oversized-instructions": { name: "OversizedInstructions", short: "AGENTS.md chain exceeds the byte budget agents load", help: "Trim the chain, move detail into nested files, or raise project_doc_max_bytes and maxInstructionBytes to match." },
  "token-budget": { name: "TokenBudget", short: "Rule file exceeds the estimated-token budget", help: "Trim the file or raise maxRuleFileTokens if the per-turn cost is deliberate." },
  "shadowed-rule-file": { name: "ShadowedRuleFile", short: "AGENTS.md shadowed by AGENTS.override.md", help: "Codex reads only the override in that directory; merge or delete the shadowed file." },
  "conflicting-directive": { name: "ConflictingDirective", short: "Nested rule file contradicts an ancestor directive", help: "Align the directives, or suppress with <!-- drift-ignore --> if the override is intentional." },
  "duplicate-instructions": { name: "DuplicateInstructions", short: "Nested rule file copies ancestor lines verbatim", help: "Delete the copies; inheritance already delivers them and they burn the shared budget twice." },
};

/**
 * SARIF 2.1.0 log for GitHub code scanning / any SARIF consumer.
 * Rule ids are stable; errors map to `error`, warnings to `warning`
 * (budget/structural findings never flood the Security tab as errors
 * unless you promote them in config).
 */
export function formatSarif(result: LintResult, options: { version?: string } = {}): Record<string, unknown> {
  const usedRules = [...new Set(result.diagnostics.map((d) => d.rule))];
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: { driver: {
        name: "drift-linter",
        ...(options.version ? { version: options.version, semanticVersion: options.version } : {}),
        informationUri: "https://github.com/guanyy07/drift-linter",
        rules: usedRules.map((id) => ({
          id, name: RULE_METADATA[id].name,
          shortDescription: { text: RULE_METADATA[id].short },
          help: { text: RULE_METADATA[id].help },
          defaultConfiguration: { level: DEFAULT_SEVERITY[id] === "error" ? "error" : "warning" },
        })),
      } },
      results: result.diagnostics.map((d) => ({
        ruleId: d.rule,
        level: d.severity === "error" ? "error" : "warning",
        message: { text: d.message },
        locations: [{ physicalLocation: {
          artifactLocation: { uri: d.file },
          region: { startLine: Math.max(1, d.line) },
        } }],
        ...(d.suggestion ? { properties: {
          suggestion: d.suggestion, suggestionSource: d.suggestionSource,
          ...(d.fix ? { fix: d.fix } : {}),
        } } : {}),
        partialFingerprints: {
          "drift-linter/v1": createHash("sha256")
            .update(`${d.file}\0${d.line}\0${d.rule}\0${d.reference}`).digest("hex").slice(0, 16),
        },
      })),
      properties: { filesChecked: result.filesChecked },
    }],
  };
}

// ---------------------------------------------------------------- compile

export const COMPILE_TARGETS = [
  "AGENTS.md", "CLAUDE.md", "GEMINI.md",
  ".github/copilot-instructions.md", ".cursor/rules/project.mdc",
] as const;

export interface CompileOptions {
  /** Name shown in the generated-file header. Default: "the source rules file". */
  sourceName?: string;
  /** Subset of COMPILE_TARGETS to emit. Default: all. */
  targets?: string[];
}

/** Compile one source rule file to every agent format. Output is deterministic. */
export function compileRules(source: string, options: CompileOptions = {}): Record<string, string> {
  // Normalise BOM/CRLF so --check is stable across git autocrlf settings.
  const body = stripFrontmatter(source).trim() + "\n";
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  // A source name containing "-->" must not break out of the header comment.
  const sourceName = (options.sourceName ?? "the source rules file")
    .replace(/[<>\r\n]/g, " ").replace(/--+/g, "-");
  const header = `<!-- Generated by drift-linter from ${sourceName} (sha256:${hash}). Edit the source, then re-run drift-linter --compile. -->\n\n`;
  const all: Record<string, string> = {
    "AGENTS.md": header + body,
    "CLAUDE.md": header + body,
    "GEMINI.md": header + body,
    ".github/copilot-instructions.md": header + body,
    ".cursor/rules/project.mdc":
      `---\ndescription: Project rules (generated by drift-linter)\nalwaysApply: true\n---\n\n${header}${body}`,
  };
  if (!options.targets) return all;
  const out: Record<string, string> = {};
  for (const t of options.targets) {
    if (!(t in all)) throw new ConfigError(`unknown compile target "${t}" (allowed: ${COMPILE_TARGETS.join(", ")})`);
    out[t] = all[t];
  }
  return out;
}

// ---------------------------------------------------------------- baseline
//
// The ratchet: a repo adopting drift-linter usually already has drift.
// Fixing it all before CI can go green is why linters get uninstalled.
// A baseline records the diagnostics that exist today; lint then fails
// only on NEW drift, and entries whose problem got fixed are reported
// as stale so the baseline only ever shrinks. Identity is
// (file, rule, reference) with a count — line numbers and message
// wording are deliberately excluded, so moving a paragraph or rewording
// a message does not resurrect baselined debt.

export interface BaselineEntry {
  file: string;
  rule: RuleId;
  reference: string;
  count: number;
}

export interface BaselineFile {
  version: 1;
  tool: "drift-linter";
  entries: BaselineEntry[];
}

export interface BaselineOutcome {
  /** Diagnostics NOT covered by the baseline (what CI should judge). */
  result: LintResult;
  /** Diagnostics the baseline covered. */
  suppressed: Diagnostic[];
  /** Baseline entries (partly) fixed since recording: count = leftover. */
  stale: BaselineEntry[];
}

const baselineKey = (file: string, rule: string, reference: string) =>
  `${file}\0${rule}\0${reference}`;

/** Record every diagnostic in `result` as known debt. Deterministic order. */
export function buildBaseline(result: LintResult): BaselineFile {
  const counts = new Map<string, BaselineEntry>();
  for (const d of result.diagnostics) {
    const key = baselineKey(d.file, d.rule, d.reference);
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { file: d.file, rule: d.rule, reference: d.reference, count: 1 });
  }
  const entries = [...counts.values()].sort((a, b) =>
    a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule) ||
    a.reference.localeCompare(b.reference));
  return { version: 1, tool: "drift-linter", entries };
}

export function serializeBaseline(baseline: BaselineFile): string {
  return JSON.stringify(baseline, null, 2) + "\n";
}

/** Parse and strictly validate a baseline file. Throws ConfigError. */
export function parseBaseline(text: string, source = ".drift-baseline.json"): BaselineFile {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (e) { throw new ConfigError(`${source}: not valid JSON: ${(e as Error).message}`); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ConfigError(`${source}: baseline must be a JSON object.`);
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1)
    throw new ConfigError(`${source}: unsupported baseline version ${JSON.stringify(obj.version)} (expected 1). Re-run with --update-baseline.`);
  if (!Array.isArray(obj.entries))
    throw new ConfigError(`${source}: "entries" must be an array.`);
  const seen = new Set<string>();
  const entries: BaselineEntry[] = obj.entries.map((e, i) => {
    if (typeof e !== "object" || e === null || Array.isArray(e))
      throw new ConfigError(`${source}: entries[${i}] must be an object.`);
    const { file, rule, reference, count } = e as Record<string, unknown>;
    if (typeof file !== "string" || file === "" ||
        typeof rule !== "string" || !RULE_IDS.has(rule) ||
        typeof reference !== "string" ||
        typeof count !== "number" || !Number.isInteger(count) || count <= 0)
      throw new ConfigError(
        `${source}: entries[${i}] needs {file, rule (known rule id), reference, count (positive integer)}.`);
    const key = baselineKey(file, rule, reference);
    if (seen.has(key))
      throw new ConfigError(`${source}: duplicate baseline entry for ${file} ${rule} ${reference}.`);
    seen.add(key);
    return { file, rule: rule as RuleId, reference, count };
  });
  return { version: 1, tool: "drift-linter", entries };
}

/**
 * Split `result` into new vs baselined diagnostics. A baselined entry
 * with count N covers up to N matching diagnostics; a (N+1)th identical
 * problem is new drift and surfaces. Entries covering more than still
 * exists are stale (the debt shrank — prune with --update-baseline).
 */
export function applyBaseline(result: LintResult, baseline: BaselineFile): BaselineOutcome {
  const remaining = new Map<string, BaselineEntry & { left: number }>();
  for (const e of baseline.entries)
    remaining.set(baselineKey(e.file, e.rule, e.reference), { ...e, left: e.count });
  const fresh: Diagnostic[] = [];
  const suppressed: Diagnostic[] = [];
  for (const d of result.diagnostics) {
    const slot = remaining.get(baselineKey(d.file, d.rule, d.reference));
    if (slot && slot.left > 0) { slot.left--; suppressed.push(d); }
    else fresh.push(d);
  }
  const stale = [...remaining.values()]
    .filter((e) => e.left > 0)
    .map(({ file, rule, reference, left }) => ({ file, rule, reference, count: left }));
  return {
    result: { diagnostics: fresh, filesChecked: result.filesChecked },
    suppressed,
    stale,
  };
}

// ------------------------------------------------------------ changed-only
//
// Incremental adoption, the other half of the baseline ratchet: on a PR
// (or a dirty working tree) only diagnostics that this change could have
// caused should fail the run. A diagnostic is "touched" when its rule
// file changed, when the path it references changed (deleted/renamed
// target, unchanged rule file), when a script-defining manifest changed
// (missing-script), or when the drift-linter config itself changed
// (which can create or remove any diagnostic). Everything else is
// pre-existing drift this change did not introduce.

export interface ChangedOnlyOutcome {
  /** Diagnostics touched by the change (what CI should judge). */
  result: LintResult;
  /** Diagnostics hidden because the change could not have caused them. */
  hidden: Diagnostic[];
}

const SCRIPT_MANIFESTS = new Set([
  "package.json", "turbo.json", "nx.json", "project.json", "pnpm-workspace.yaml",
]);

const normRel = (p: string): string =>
  p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");

/** Resolve `ref` against the rule file's directory, repo-relative. */
function refCandidates(file: string, reference: string): string[] {
  const ref = normRel(reference);
  if (!ref || ref.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return [];
  const dir = normRel(file).split("/").slice(0, -1);
  const parts = [...dir];
  for (const seg of ref.split("/")) {
    if (seg === "." || seg === "") continue;
    else if (seg === "..") { if (!parts.length) return [ref]; parts.pop(); }
    else parts.push(seg);
  }
  const joined = parts.join("/");
  return joined === ref ? [ref] : [ref, joined];
}

const touches = (changed: string, candidate: string): boolean =>
  changed === candidate ||
  changed.startsWith(candidate + "/") ||   // file under a referenced dir
  candidate.startsWith(changed + "/");     // reference under a changed dir

/**
 * Keep only diagnostics the given changed files (repo-relative paths,
 * as `git diff --name-status` reports them, renames contributing both
 * sides) could have caused. Pure: the CLI gathers the file list.
 */
export function applyChangedOnly(
  result: LintResult, changedFiles: Iterable<string>,
): ChangedOnlyOutcome {
  const changed = [...changedFiles].map(normRel).filter(Boolean);
  const changedSet = new Set(changed);
  const configChanged = changed.some((c) => basename(c) === ".drift-linter.json");
  const manifestChanged = changed.some((c) => SCRIPT_MANIFESTS.has(basename(c)));
  const kept: Diagnostic[] = [];
  const hidden: Diagnostic[] = [];
  for (const d of result.diagnostics) {
    const touched =
      configChanged ||
      changedSet.has(normRel(d.file)) ||
      (d.rule === "missing-script" && manifestChanged) ||
      // A script name is not a path: `build` must not match build/out.js.
      (d.rule !== "missing-script" &&
        refCandidates(d.file, d.reference).some((cand) =>
          changed.some((c) => touches(c, cand))));
    (touched ? kept : hidden).push(d);
  }
  return {
    result: { diagnostics: kept, filesChecked: result.filesChecked },
    hidden,
  };
}
