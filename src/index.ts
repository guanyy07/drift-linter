import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export type Severity = "error" | "warn";
export type RuleId =
  | "dead-link" | "missing-path" | "missing-script" | "missing-symbol"
  | "unreadable-file"
  | "oversized-instructions" | "token-budget" | "shadowed-rule-file"
  | "conflicting-directive" | "duplicate-instructions";
export interface Diagnostic {
  file: string; line: number; rule: RuleId; severity: Severity;
  message: string; reference: string;
  /**
   * Exported symbol named by a `path#symbol` reference (`missing-symbol`,
   * and the `missing-path`/`dead-link` for a symbol reference whose file
   * is gone). `reference` keeps the full `path#symbol` text as written,
   * so baseline identity distinguishes symbols in the same file.
   */
  symbol?: string;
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
/**
 * Directory-scoped rule files: [directory suffix segments, filename
 * predicate, recursive?]. Cursor, Claude Code and Copilot all load
 * rule files from subdirectories of their rules directory too
 * (`.cursor/rules/frontend/components.mdc`,
 * `.claude/rules/frontend/react.md`,
 * `.github/instructions/e2e/checkout.instructions.md` — the vendors
 * document subfolders as the way to organise rules by area), so those
 * three match at any depth below the suffix. The rest are documented
 * as flat directories and stay exact: linting a file the vendor never
 * loads would manufacture drift out of archived notes.
 */
const RULE_DIRS: Array<[string[], (name: string) => boolean, boolean?]> = [
  [[".cursor", "rules"], (n) => n.endsWith(".mdc") || n.endsWith(".md"), true],
  [[".github"], (n) => n === "copilot-instructions.md"], // GitHub Copilot (note: not "muse-instructions.md")
  [[".github", "instructions"], (n) => n.endsWith(".instructions.md"), true],
  [[".windsurf", "rules"], (n) => n.endsWith(".md")],
  [[".continue", "rules"], (n) => n.endsWith(".md")],
  [[".claude", "rules"], (n) => n.endsWith(".md"), true],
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
  "dead-link", "missing-path", "missing-script", "missing-symbol", "unreadable-file",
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

/**
 * JSON.parse, tolerating a UTF-8 BOM. Windows editors and PowerShell 5.1
 * write BOM-prefixed JSON by default, and the ecosystem readers of these
 * files (npm for package.json, Node's JSON loader) strip it — but
 * JSON.parse itself throws on the BOM. Without this, a BOM config crashed
 * the whole lint, and a BOM package.json read as "no package here", which
 * manufactured false missing-script errors for that package's scripts.
 */
function parseJsonText(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ""));
}

export function loadConfig(root: string, options: LintOptions = {}): DriftConfig {
  if (options.config) return validateConfig(options.config, "inline config");
  const path = options.configPath ? resolve(options.configPath) : join(root, ".drift-linter.json");
  if (!existsSync(path)) {
    if (options.configPath) throw new ConfigError(`config file not found: ${path}`);
    return {};
  }
  let parsed: unknown;
  try { parsed = parseJsonText(readFileSync(path, "utf8")); }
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
  for (const [suffix, pred, recursive] of RULE_DIRS) {
    if (!pred(name)) continue;
    // The suffix may sit under a package directory (monorepo); a
    // recursive rules directory may also have organisation
    // subdirectories between the suffix and the file.
    for (let at = 0; at + suffix.length <= dirSegs.length; at++) {
      if (!recursive && at + suffix.length !== dirSegs.length) continue;
      if (suffix.every((s, i) => dirSegs[at + i] === s)) return true;
    }
  }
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

/** Strip a UTF-8 BOM and normalise CRLF/CR to LF (Windows-authored rules). */
export function normalizeContent(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** Blank out YAML frontmatter (Cursor/Copilot globs are not real paths), keeping line numbers. */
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
  if (segsAll.some((s) => s === "target" || s.endsWith("-target")))
    return null;                                             // cargo build dir anywhere (`tools/mordant/target`, `rust-target/plan.json`, oven-sh/bun)
  const base = basename(v);
  if (/^\.env(\..+)?$/.test(base)) return null;              // secrets file, legitimately absent
  if (/(^|\.)local\./.test(base)) return null;               // machine-local copy target (config/local.json style)
  if (/\.generated\./.test(base) || /^generated\./i.test(base)) return null; // generated artifact (`generated.d.ts`, `src/runtime/bake/generated.ts`)
  if (base === "compile_commands.json") return null;         // CMake/clangd compilation database, generated, never committed
  if (base.split(/[-_.]/).includes("foo")) return null;      // placeholder example name (`bun_no_foo.rs`, `no_foo_bar.rs`)
  if (/^\.[a-z0-9]+(\.[a-z0-9]+)*$/i.test(base) && PATH_EXT.test(base)) return null; // extension-only token: .spec.ts, .mjs
  if (NAMING_PLACEHOLDER.test(base)) return null;            // naming-convention example, not a file
  if (!v.includes("/")) return PATH_EXT.test(v) ? v : null;  // bare filename needs a known extension
  const segs = v.split("/").filter((s) => s && s !== "." && s !== "..");
  if (segs.length && segs.every((s) => /^[A-Z][A-Z0-9]*$/.test(s))) return null; // CI/CD and other acronyms
  return v;
}

/** A JS/TS identifier (Unicode letters allowed), the shape of an export name. */
const SYMBOL_NAME = /^[$_\p{L}][$_\p{L}\p{N}\u200c\u200d]*$/u;
/** Markdown files: `#fragment` is a heading anchor, never a symbol. */
const MARKDOWN_EXT = /\.(md|mdc|markdown)$/i;
/** JS/TS module extensions that support symbol checks. */
const JS_MODULE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
/**
 * Other languages' source files: `main.py#run` reads as a symbol
 * reference, so it is diagnosed as unsupported (fail-closed) instead
 * of silently passing. Data/doc/config fragments are pointers, not
 * symbols — `package.json#scripts`, `docs/guide.md#setup`,
 * `styles.css#header` keep their pre-existing anchor semantics and
 * only the file is checked.
 */
const UNSUPPORTED_CODE_EXT =
  /\.(?:py|rb|rs|go|java|kt|kts|swift|c|h|cpp|cxx|hpp|cs|php|vue|svelte|astro|ex|exs|erl|hs|ml|scala|clj|lua|pl|jl|dart|groovy|sh|bash|zsh|fish|ps1|sql|proto)$/i;

export interface ParsedPathRef {
  value: string;
  /** Exported symbol from a `path#symbol` reference, when present. */
  symbol?: string;
}

/**
 * `normalizePathRef`, plus symbol references: `src/index.ts#foo` asks not
 * just "does the file exist?" but "does it still export `foo`?". The
 * fragment is a symbol only when it is a plain identifier — `#L10` /
 * `#L10-L20` are GitHub line anchors and stay stripped, as do Markdown
 * heading anchors (`docs/guide.md#setup` checks the file, not the
 * heading). Symbol references are recorded for JS/TS and extensionless
 * paths, and for other languages' source files (`main.py#run`) so the
 * linter can diagnose them as unsupported instead of silently passing;
 * fragments on data/doc/config files are pointers and stay stripped.
 * References without a symbol return exactly what `normalizePathRef`
 * returned before.
 */
export function parsePathRef(
  raw: string,
  opts: { decode?: boolean; allowSpace?: boolean } = {},
): ParsedPathRef | null {
  const v = raw.trim().replace(/[),;]+$/, "");
  const hash = v.lastIndexOf("#");
  if (hash > 0) {
    const fragment = v.slice(hash + 1).replace(/\.$/, "");
    const pathPart = v.slice(0, hash);
    const cleanPart = pathPart.replace(/[),;]+$/, "");
    const symbolShaped = JS_MODULE_EXT_RE.test(cleanPart) ||
      UNSUPPORTED_CODE_EXT.test(cleanPart) ||
      !/\.[A-Za-z0-9]+$/.test(cleanPart.replace(/\/$/, ""));
    if (SYMBOL_NAME.test(fragment) && !/^L\d+(?:-L\d+)?$/.test(fragment) &&
        !MARKDOWN_EXT.test(cleanPart) && symbolShaped) {
      const value = normalizePathRef(pathPart, opts);
      return value ? { value, symbol: fragment } : null;
    }
  }
  const value = normalizePathRef(raw, opts);
  return value ? { value } : null;
}

export type ScriptScope =
  | { type: "default" }                       // nearest package.json upward + repo root
  | { type: "dir"; dir: string }              // cd <dir> && ..., --prefix/--dir
  | { type: "package"; target: string; targets?: string[] } // pnpm --filter / yarn workspace / npm -w / turbo --filter / nx project
  | { type: "fanout" };                       // pnpm -r / npm --workspaces / yarn workspaces run / turbo run / nx run-many

export interface Reference {
  kind: "link" | "path" | "script";
  /** Path as written, without any `#symbol` fragment. */
  value: string;
  line: number;
  /** Exported symbol named by a `path#symbol` reference, when present. */
  symbol?: string;
  scope?: ScriptScope;
  /** Script referenced without `run` (`pnpm tsx`): may be a dependency binary, not a script. */
  runless?: boolean;
  /** Task-runner reference (`turbo run build`, `nx run app:test`, `make test`): value is the task/target name. */
  runner?: "turbo" | "nx" | "make";
  /** Explicit makefile from `make -f <file>`, as written. */
  makefile?: string;
}

const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/**
 * Subcommands that are never package.json scripts, per manager — but
 * only in the run-less form (`pnpm rebuild`, `yarn dedupe`). The
 * explicit form names a script even when it collides with a builtin:
 * `bun run build`, `npm run ci` and `pnpm run install` run the
 * package.json script of that name, so a renamed one is drift.
 * pnpm/yarn lists cover the documented commands and their aliases
 * (yarn: classic + berry union — a name that is a builtin in either
 * generation is never flagged run-less, at the cost of a possible
 * miss in the other). npm/bun run-less forms are further restricted
 * to lifecycle scripts below, so their lists only need the names
 * that could shadow one.
 */
const BUILTINS: Record<string, Set<string>> = {
  npm: new Set(["install", "ci", "exec", "dlx", "init", "publish", "add", "remove", "update", "link", "pack", "version", "view", "audit", "cache", "config", "doctor", "explain", "fund", "ls", "list", "outdated", "ping", "prefix", "root", "search", "token", "whoami", "help", "run-script"]),
  pnpm: new Set([
    "install", "i", "add", "remove", "rm", "uninstall", "un", "update", "up",
    "dlx", "exec", "create", "init", "publish", "link", "unlink", "store",
    "fetch", "deploy", "env", "setup", "approve-builds", "ignored-builds",
    "why", "list", "ls", "outdated", "audit", "root", "bin", "help",
    "rebuild", "prune", "dedupe", "patch", "patch-commit", "patch-remove",
    "import", "licenses", "pack", "view", "info", "show", "whoami",
    "config", "doctor", "server", "self-update", "login", "logout",
    "version", "search", "ping", "cat-file", "cat-index", "find-hash",
  ]),
  yarn: new Set([
    "install", "add", "remove", "up", "upgrade", "dlx", "exec", "create",
    "init", "publish", "link", "unlink", "node", "config", "cache", "info",
    "why", "list", "outdated", "audit", "bin", "help", "set", "plugin",
    "version", "pack", "npm",
    "dedupe", "explain", "constraints", "stage", "rebuild", "patch",
    "patch-commit", "unplug", "import", "licenses", "autoclean", "check",
    "global", "login", "logout", "whoami", "owner", "policies", "tag",
    "team", "upgrade-interactive", "versions", "generate-lock-entry",
  ]),
  bun: new Set(["install", "add", "remove", "update", "x", "create", "init", "publish", "link", "unlink", "build", "test", "repl", "upgrade", "pm", "help"]),
};
/** npm/bun only run these lifecycle scripts without `run`. */
const RUNLESS_LIFECYCLE = new Set(["test", "start", "stop", "restart"]);
const SCRIPT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9:_.-]*$/; // no `/`: `bun run file.ts` runs a file, not a script
/**
 * Manager flags that consume the next token as their value, per manager
 * (the `--flag=value` form needs no table: it is one token). Without
 * this, the value is read as the subcommand: `pnpm --reporter silent
 * run build` flagged a missing script named "silent" while the real
 * `build` went unchecked, and `npm --loglevel silent run build`
 * extracted nothing at all. Only documented value-taking flags are
 * listed — a boolean flag mistakenly listed here would eat the script
 * name and hide drift, the worse failure. Unknown flags are still
 * skipped without consuming a value, so an unlisted value flag keeps
 * the old behaviour rather than guessing.
 */
const MANAGER_VALUE_FLAGS: Record<string, Set<string>> = {
  npm: new Set([
    "--loglevel", "--registry", "--cache", "--userconfig", "--globalconfig",
    "--tag", "--otp", "--install-strategy", "--script-shell", "--cafile",
    "--cert", "--key", "--proxy", "--https-proxy", "--noproxy", "--editor",
    "--browser", "--logs-max", "--maxsockets", "--fetch-retries",
    "--include", "--exclude",
  ]),
  pnpm: new Set([
    "--reporter", "--use-node-version", "--store-dir", "--virtual-store-dir",
    "--modules-dir", "--registry", "--proxy", "--https-proxy", "--cafile",
    "--cert", "--key", "--network-concurrency", "--child-concurrency",
    "--workspace-concurrency", "--fetch-retries",
    "--changed-files-ignore-pattern",
  ]),
  yarn: new Set([
    "--modules-folder", "--cache-folder", "--global-folder", "--link-folder",
    "--mutex", "--registry", "--proxy", "--https-proxy", "--network-timeout",
    "--network-concurrency",
  ]),
  // bun's `-r`/`--preload` takes a module; it is not pnpm's recursive flag.
  bun: new Set(["--env-file", "--config", "-c", "--preload", "-r", "--conditions"]),
};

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

/**
 * Make targets: `make build test`, `make -C packages/api test`,
 * `make -f Makefile.ci release`, `make FOO=bar -j4 test`. Every named
 * target is a reference. Only code spans/fences count (`allowRunless`):
 * in prose "make test" is as likely a verb phrase as a command, the
 * same reason run-less scripts need a code span. File targets are
 * skipped — a name with a `.` or `/` (`make app.o`, `make dist/app`)
 * can be built by pattern/implicit rules we do not model, and flagging
 * it would false-positive; plain names (`test`, `db-migrate`) are the
 * documented-command shape AGENTS.md files actually use. Variable
 * assignments may appear anywhere on the line and are not targets.
 */
const MAKE_TARGET = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** Make flags that consume the next token as their value. */
const MAKE_VALUE_FLAGS = new Set([
  "-C", "--directory", "-f", "--file", "--makefile", "-I", "--include-dir",
  "-o", "--old-file", "--assume-old", "-W", "--what-if", "--new-file",
  "--assume-new", "-E", "--eval", "--output-sync",
]);
function parseMake(args: string[], line: number, allowRunless: boolean, cdDir: string | null): Reference[] {
  if (!allowRunless) return [];
  let dir: string | null = cdDir;
  let makefile: string | undefined;
  const targets: string[] = [];
  let flagsDone = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (!flagsDone && a === "--") { flagsDone = true; continue; }
    if (!flagsDone && a.startsWith("-") && a !== "-") {
      const eq = a.match(/^(--directory|--file|--makefile)=(.+)$/);
      if (eq) {
        if (eq[1] === "--directory") dir = dir && dir !== "~" ? `${dir}/${eq[2]}` : eq[2];
        else makefile = eq[2];
        continue;
      }
      if (MAKE_VALUE_FLAGS.has(a)) {
        const v = args[++k];
        if (v !== undefined) {
          if (a === "-C" || a === "--directory")
            dir = dir && dir !== "~" ? `${dir}/${v}` : v;
          else if (a === "-f" || a === "--file" || a === "--makefile") makefile = v;
        }
        continue;
      }
      // Attached short-flag values: `-Csub`, `-fMakefile.ci`, `-j4`;
      // combined booleans (`-sBk`) carry no value and are skipped whole.
      const attached = a.match(/^-[A-Za-z]*?([Cf])(.+)$/);
      if (attached && !a.startsWith("--")) {
        if (attached[1] === "C") dir = dir && dir !== "~" ? `${dir}/${attached[2]}` : attached[2];
        else makefile = attached[2];
        continue;
      }
      // `-j`/`-l` (and long forms) take an optional numeric value:
      // `make -j 4 test` is jobs=4, but `make -j test` is the target.
      if (/^(-j|-l|--jobs|--load-average)$/.test(a) && /^\d+(\.\d+)?$/.test(args[k + 1] ?? "")) k++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
      // A quoted assignment value may contain spaces the tokeniser split
      // (`make MSG="hello world" test`): swallow through the closing
      // quote so `world` is not read as a target.
      const q = a.match(/=(["'])/)?.[1];
      if (q && a.split(q).length % 2 === 0)
        while (k + 1 < args.length && !args[++k].includes(q)) { /* inside quotes */ }
      continue;
    }
    if (MAKE_TARGET.test(a)) targets.push(a);
  }
  const scope: ScriptScope = dir ? { type: "dir", dir } : { type: "default" };
  return targets.map((value) => ({
    kind: "script" as const, value, line, scope, runner: "make" as const,
    ...(makefile ? { makefile } : {}),
  }));
}

/** Parse one shell-ish command segment; returns script/task references (possibly several). */
function parseCommand(segment: string, line: number, cdDir: string | null, allowRunless: boolean): Reference[] {
  // Token cleanup strips quoting/bracketing and one sentence-final
  // punctuation mark ("run npm run deploy." names the deploy script,
  // not "deploy.") — but not a pnpm/turbo dependency selector's
  // trailing "..." (`--filter @acme/web...`), which resolution reads.
  const tokens = segment.trim().split(/\s+/)
    .map((t) => t.replace(/^['"`(]+/, "").replace(/(?<!\.\.)[.!?]$/, "").replace(/['"`,;)]+$/, ""))
    .filter(Boolean);
  let i = 0;
  while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) || tokens[i] === "cross-env" || tokens[i] === "env")) i++;
  // Runner wrappers: `npx turbo run build`, `pnpm exec nx run app:test`.
  if ((tokens[i] === "npx" || tokens[i] === "bunx") && (tokens[i + 1] === "turbo" || tokens[i + 1] === "nx")) i++;
  else if (MANAGERS.has(tokens[i] ?? "") && ["dlx", "exec", "x"].includes(tokens[i + 1] ?? "") &&
           (tokens[i + 2] === "turbo" || tokens[i + 2] === "nx")) i += 2;
  const mgr = tokens[i];
  if (mgr === "turbo") return parseTurbo(tokens.slice(i + 1), line, allowRunless);
  if (mgr === "nx") return parseNx(tokens.slice(i + 1), line, allowRunless);
  if (mgr === "make" || mgr === "gmake")
    return parseMake(tokens.slice(i + 1), line, allowRunless, cdDir);
  if (!mgr || !MANAGERS.has(mgr)) return [];
  let scope: ScriptScope = cdDir ? { type: "dir", dir: cdDir } : { type: "default" };
  const args = tokens.slice(i + 1);
  let j = 0;
  const nextValue = (): string | undefined => args[++j];
  while (j < args.length) {
    const a = args[j];
    const eq = a.match(/^(--filter|--filter-prod|--workspace|-w|-F|--dir|--prefix|--cwd)=(.+)$/);
    if (eq) {
      // `--filter=@acme/web` targets exactly that package, same as the
      // space-separated form; treating it as untargeted would let the
      // root/workspace fallback mask a deleted script.
      if (["--filter", "--filter-prod", "--workspace", "-w", "-F"].includes(eq[1]))
        scope = { type: "package", target: eq[2] };
      else scope = { type: "dir", dir: eq[2] };
    } else if (a === "--filter" || a === "--filter-prod" || a === "-F" || a === "--workspace" ||
               (a === "-w" && mgr !== "pnpm")) {
      // `-w` is npm's `--workspace <name>`, but pnpm's `-w` is the
      // boolean `--workspace-root`: `pnpm -w run build` runs the root
      // script, it does not target a package named "run" (which made
      // the reference unresolvable and silently unchecked). The root
      // script is in the default scope, so pnpm's `-w` needs no scope
      // of its own — at the cost of a possible miss when a nested rule
      // file documents `pnpm -w run x` and only the nested package
      // defines `x`.
      const t = nextValue(); if (t) scope = { type: "package", target: t };
    } else if (a === "--dir" || a === "-C" || a === "--prefix" || a === "--cwd") {
      const t = nextValue(); if (t) scope = { type: "dir", dir: t };
    } else if (MANAGER_VALUE_FLAGS[mgr].has(a)) {
      j++; // consume the flag's value so it is not read as the subcommand
    } else if (a === "-r" || a === "--recursive" || a === "--workspaces") {
      scope = { type: "fanout" };
    } else if (a.startsWith("-")) {
      // other flag; `--flag=value` carries its value, bare flags here take none we care about
    } else break;
    j++;
  }
  const sub = args[j];
  if (!sub) return [];
  const fanoutTail = args.slice(j + 1).includes("--workspaces");
  // Builtin names are excluded only run-less: `bun build` is the
  // bundler, but `bun run build` is the build script (see BUILTINS).
  const mk = (name: string | undefined, runless = false): Reference | null =>
    name && SCRIPT_NAME.test(name) && !PATH_EXT.test(name) &&
    !(runless && BUILTINS[mgr].has(name))
      ? { kind: "script", value: name, line, scope: fanoutTail ? { type: "fanout" } : scope, runless }
      : null;
  if (sub === "run" || sub === "run-script") {
    // Selector flags may follow `run`, before the script name:
    // `pnpm run -F docs test:local:unwatch` (supabase/supabase) targets
    // the `docs` package — reading `docs` as the script name was a false
    // missing-script error. Known value flags consume their value
    // (`npm run --loglevel silent build`); unknown leading flags
    // (`--if-present`, `--silent`) are skipped without consuming one;
    // flags after the script name belong to the script, untouched.
    let k = j + 1;
    while (k < args.length) {
      const a = args[k];
      const eq = a.match(/^(--filter|--filter-prod|--workspace|-w|-F|--dir|--prefix|--cwd)=(.+)$/);
      if (eq) {
        if (["--filter", "--filter-prod", "--workspace", "-w", "-F"].includes(eq[1]))
          scope = { type: "package", target: eq[2] };
        else scope = { type: "dir", dir: eq[2] };
        k++;
        continue;
      }
      if (a === "--filter" || a === "--filter-prod" || a === "-F" || a === "--workspace" ||
          (a === "-w" && mgr !== "pnpm")) {
        const t = args[k + 1];
        if (t) scope = { type: "package", target: t };
        k += 2;
        continue;
      }
      if (MANAGER_VALUE_FLAGS[mgr].has(a)) { k += 2; continue; }
      if (a === "--dir" || a === "-C" || a === "--prefix" || a === "--cwd") {
        const t = args[k + 1];
        if (t) scope = { type: "dir", dir: t };
        k += 2;
        continue;
      }
      if (a === "-r" || a === "--recursive" || a === "--workspaces") {
        scope = { type: "fanout" };
        k++;
        continue;
      }
      if (a.startsWith("-")) { k++; continue; }
      break;
    }
    return [mk(args[k])].filter((r): r is Reference => r !== null);
  }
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
  // `pnpm t` / `pnpm tst` / `npm t` are documented aliases for the
  // `test` script, not scripts named `t` (oxc-project/oxc runs
  // `pnpm t -u` for vitest snapshot updates). Explicit `pnpm run t`
  // above stays literal.
  const aliased = (mgr === "pnpm" || mgr === "npm") && (sub === "t" || sub === "tst")
    ? "test" : sub;
  if ((mgr === "npm" || mgr === "bun") && !RUNLESS_LIFECYCLE.has(aliased)) return [];
  return [mk(aliased, true)].filter((r): r is Reference => r !== null);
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
    // Shell transcripts copy the prompt: `$ pnpm run build` in a fence
    // or code span is the command `pnpm run build`, prompt and all —
    // without stripping it, the whole line extracted nothing and a
    // renamed script linted clean. Code contexts only (allowRunless):
    // in prose a `$` is money, not a prompt. `$VAR` is untouched, the
    // prompt is `$` followed by whitespace.
    const seg = allowRunless ? part.trim().replace(/^\$\s+/, "") : part.trim();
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
    if (!allowRunless) {
      // Prose: an explicit `run` form is a command wherever it sits in
      // the sentence, not only at the start of the line — "Before
      // merging, run npm run deploy", a bullet or numbered item without
      // backticks ("- npm run deploy"), a heading. Parsing only the
      // segment start extracted nothing from those, so a renamed
      // script documented in plain sentences linted clean while the
      // same command backticked or at line start was an error.
      // Run-less forms stay code-span/fence only ("yarn is great" is
      // not a script reference), which parseCommand already enforces
      // for every form except yarn's workspace selectors — those are
      // also noun phrases ("the yarn workspace web package"), so in
      // mid-sentence prose they count only with an explicit `run`.
      // Words naming the mechanism itself ("npm run scripts are
      // defined in package.json") are not script names either.
      // A `$`-prefixed prose segment keeps its old meaning (money /
      // quoted transcript, not an instruction): the prompt is only
      // stripped in code contexts.
      if (seg.startsWith("$ ")) continue;
      for (const m of seg.matchAll(/(?<![\w./-])(?:npm|pnpm|yarn|bun|turbo|nx)(?=\s)/g)) {
        if (m.index === 0) continue; // segment start already parsed above
        const rest = seg.slice(m.index);
        if (/^yarn\s+workspaces?\s/.test(rest) &&
            !/^yarn\s+workspace\s+\S+\s+run\s/.test(rest) &&
            !/^yarn\s+workspaces\s+(?:run\s|foreach\b[^;]*\brun\s)/.test(rest))
          continue;
        const refs = parseCommand(rest, line, cdDir, false)
          .filter((r) => !PROSE_GENERIC_RUN_WORDS.has(r.value));
        // Turbo collects every following bare word as a task; in a
        // sentence only the first is certainly one ("turbo run build
        // before merging" is not tasks build/before/merging). The
        // segment-start parse above keeps the full task list.
        out.push(...(refs[0]?.runner === "turbo" ? refs.slice(0, 1) : refs));
      }
    }
  }
  return cdDir;
}

/** Words after `npm run` that name the mechanism, not a script, in prose. */
const PROSE_GENERIC_RUN_WORDS = new Set(["script", "scripts", "command", "commands", "lifecycle"]);

/** ASCII punctuation: a backslash before one of these is a Markdown escape. */
const ASCII_PUNCT = /[!-/:-@\[-`{-~]/;

/**
 * Parse an inline link/image tail starting at its `(`: optional
 * whitespace, an optional destination (angle-bracket form keeps its
 * `<>` so the caller knows spaces are allowed; backslash escapes are
 * resolved), an optional quoted/parenthesised title, then `)`.
 * Returns null when the tail is not well-formed — an unterminated or
 * junk-titled `(...)` renders as literal text, not a link, so its
 * would-be destination must not be flagged either.
 */
function parseLinkTail(
  text: string, openParen: number,
): { dest: string; end: number } | null {
  let i = openParen + 1;
  const skipWs = (): boolean => {
    const start = i;
    while (text[i] === " " || text[i] === "\t") i++;
    return i > start;
  };
  skipWs();
  let dest = "";
  if (text[i] === "<") {
    i++;
    let inner = "";
    while (i < text.length && text[i] !== ">") {
      if (text[i] === "\\" && ASCII_PUNCT.test(text[i + 1] ?? "")) {
        inner += text[i + 1]; i += 2; continue;
      }
      if (text[i] === "<") return null;
      inner += text[i++];
    }
    if (i >= text.length) return null;
    i++; // the closing >
    dest = `<${inner}>`;
  } else if (text[i] !== ")" && text[i] !== '"' && text[i] !== "'") {
    // Bare destination: no whitespace, balanced unescaped parens
    // (`docs/file(1).md`); escapes resolve (`docs/my\_file.md`).
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\" && ASCII_PUNCT.test(text[i + 1] ?? "")) {
        dest += text[i + 1]; i += 2; continue;
      }
      if (c === " " || c === "\t") break;
      if (c === "(") depth++;
      else if (c === ")") { if (depth === 0) break; depth--; }
      dest += c;
      i++;
    }
    if (depth !== 0) return null; // unbalanced `(` swallows the closer
  }
  // dest === "" here means a title-only tail (`[a]("title")`): the
  // title needs no separating whitespace when there is no destination.
  const hadWs = skipWs() || dest === "";
  if (text[i] === ")") return { dest, end: i + 1 };
  const quote = text[i];
  if (!hadWs || (quote !== '"' && quote !== "'" && quote !== "(")) return null;
  i++;
  const close = quote === "(" ? ")" : quote;
  while (i < text.length && text[i] !== close) {
    if (text[i] === "\\" && ASCII_PUNCT.test(text[i + 1] ?? "")) { i += 2; continue; }
    if (quote === "(" && text[i] === "(") return null;
    i++;
  }
  if (i >= text.length) return null;
  i++;
  skipWs();
  return text[i] === ")" ? { dest, end: i + 1 } : null;
}

/**
 * Parse an inline link or image whose `[` is at `openBracket`, honouring
 * backslash escapes and balanced nested brackets — a badge
 * (`[![alt](img)](link)`) is a link whose text is an image, and plain
 * nested brackets (`[see [inner] docs](dest)`) are link text. A nested
 * inline *link* inside link text wins over the outer brackets
 * (CommonMark), so the outer parse fails and the caller rescans and
 * finds the inner link; a link inside an image's alt text is not
 * rendered, so it does not invalidate (or get extracted from) the image.
 */
function parseInlineLink(
  text: string, openBracket: number, isImage: boolean,
): { dest: string; end: number } | null {
  const stack: boolean[] = [isImage]; // per open bracket: image or link
  let i = openBracket + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\" && ASCII_PUNCT.test(text[i + 1] ?? "")) { i += 2; continue; }
    if (c === "!" && text[i + 1] === "[") { stack.push(true); i += 2; continue; }
    if (c === "[") { stack.push(false); i++; continue; }
    if (c === "]") {
      const wasImage = stack.pop()!;
      i++;
      if (stack.length === 0)
        return text[i] === "(" ? parseLinkTail(text, i) : null;
      if (!wasImage && !isImage && text[i] === "(" && parseLinkTail(text, i))
        return null; // inner link wins; outer brackets are literal
      continue;
    }
    i++;
  }
  return null;
}

/**
 * Yield inline-link destinations from a line. Images are consumed whole
 * and yield nothing (badges/assets are not contract references), but a
 * link wrapping an image yields its own destination. Escaped syntax
 * (`\[not a link](...)`) is literal text and yields nothing, while an
 * escaped `!` (`\![alt](...)`) leaves a real link behind.
 */
function linkDestinations(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\" && ASCII_PUNCT.test(text[i + 1] ?? "")) { i += 2; continue; }
    const isImage = c === "!" && text[i + 1] === "[";
    if (!isImage && c !== "[") { i++; continue; }
    const parsed = parseInlineLink(text, isImage ? i + 1 : i, isImage);
    if (!parsed) { i++; continue; }
    if (!isImage && parsed.dest) out.push(parsed.dest);
    i = parsed.end;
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
    const prose = text.replace(/(`+)([^\n]+?)\1/g,
      (_whole: string, _ticks: string, inner: string, offset: number, wholeLine: string) => {
      const v = inner.trim().replace(/^`+|`+$/g, "").trim();
      // Quoted Markdown link/image syntax is an example, not a path
      // (`app/[slug]/page.tsx` has brackets but no `](`, and stays checked).
      if (/!?\[[^\]]*\]\(/.test(v)) return " ";
      const before = refs.length;
      extractScripts(v, line, true, refs);
      if (refs.length === before) {
        // Context that makes the token not a path reference at all:
        // an anti-example immediately governed by a negation
        // ("`test/` (NOT `spec/` - Rails uses Minitest)", rails/rails —
        // a verb in between, "do not edit `src/x.ts`", stays checked);
        // an `owner/repo` slug named as one ("`supabase/troubleshooting`
        // repo", supabase/supabase, where the owner happens to also be
        // a root directory); a branch-name prefix ("Branch names must
        // start with `claude/`", oven-sh/bun).
        const beforeText = wholeLine.slice(0, offset);
        const afterText = wholeLine.slice(offset + _whole.length);
        const antiExample = /\b(?:not|never|no)\s*$/i.test(beforeText);
        const repoSlug = /^[\w.-]+\/[\w.-]+$/.test(v) &&
          /^\s+(?:repo|repository)\b/i.test(afterText);
        const branchPrefix = /^[\w.-]+\/$/.test(v) &&
          /\bbranch(?:es| names?)?\b[^`]*\b(?:start with|starts with|prefix)/i.test(beforeText);
        const p = antiExample || repoSlug || branchPrefix ? null : parsePathRef(v);
        if (p) refs.push({ kind: "path", value: p.value, line,
          ...(p.symbol ? { symbol: p.symbol } : {}) });
      }
      return " ";
    });
    // Reference-style link definitions: `[label]: docs/guide.md "Title"`.
    // Footnote definitions (`[^1]: ...`) are prose, not path references.
    // Escapes in the label (`[a\]b]: ...`) and destination resolve like
    // inline links; an escaped opening bracket is literal text and the
    // anchored match already excludes it.
    const refDef = prose.match(
      /^\s{0,3}\[(?!\^)(?:\\.|[^\]\\])+\]:\s*(<(?:\\.|[^>\\])+>|\S+)/);
    if (refDef) {
      const dest = refDef[1].replace(/\\([!-/:-@\[-`{-~])/g, "$1");
      const v = parsePathRef(dest, { decode: true, allowSpace: dest.startsWith("<") });
      if (v) refs.push({ kind: "link", value: v.value, line,
        ...(v.symbol ? { symbol: v.symbol } : {}) });
    }
    // Markdown links (not images: badges/assets are not contract
    // references — but the link wrapping a badge is, and escaped syntax
    // is literal text). Destinations may contain balanced parentheses
    // (`docs/file(1).md`), angle-bracket form with spaces
    // (`<docs/my file.md>`), and an optional title.
    for (const dest of linkDestinations(prose)) {
      const v = parsePathRef(dest, { decode: true, allowSpace: dest.startsWith("<") });
      if (v) refs.push({ kind: "link", value: v.value, line,
        ...(v.symbol ? { symbol: v.symbol } : {}) });
    }
    // HTML anchors are links too (`<a href="docs/guide.md">`).
    for (const m of prose.matchAll(/<a\s[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
      const v = parsePathRef(m[1] ?? m[2], { decode: true, allowSpace: true });
      if (v) refs.push({ kind: "link", value: v.value, line,
        ...(v.symbol ? { symbol: v.symbol } : {}) });
    }
    // @imports (Claude Code / Gemini CLI): @docs/foo.md, @./local.md,
    // and symbol references: @src/index.ts#foo
    for (const m of prose.matchAll(/(?:^|\s)@(\.?\.?\/[^\s`]+|[\p{L}\p{N}._-]+\/[^\s`]*\.[A-Za-z0-9]+(?:#[$_\p{L}][$_\p{L}\p{N}\u200c\u200d]*)?)/gu)) {
      const v = parsePathRef(m[1]);
      if (v) refs.push({ kind: "path", value: v.value, line,
        ...(v.symbol ? { symbol: v.symbol } : {}) });
    }
    // Prose: only explicit `run` / targeted forms count as script references.
    extractScripts(prose, line, false, refs);
  });
  // De-duplicate identical references on the same line.
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = `${r.kind}:${r.value}#${r.symbol ?? ""}:${r.line}:${JSON.stringify(r.scope ?? null)}:${r.runless ?? false}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------- symbols
//
// Symbol-level checks: does `src/index.ts` still export `foo`? The scan
// is deliberately lightweight and dependency-free — no TypeScript
// compiler. Comments, string contents, template literals and regex
// literals are masked out first (same length, newlines kept), so an
// `export` mentioned in prose, a string or a test fixture string cannot
// satisfy a reference; then the export statements are read off the
// masked code. What cannot be enumerated statically is reported as
// `unverifiable` / `starFrom` and never flagged: precision over recall,
// like the rest of this linter. Known limits: JSX text that literally
// reads `export const foo` counts as an export (a miss, never a false
// positive), and exports inside `declare module` / `namespace` blocks
// count as module exports for the same reason.

export interface ModuleExports {
  /** Named exports declared in this file (not via `export *`). */
  names: Set<string>;
  /** An `export default` / `export =` / `module.exports =` is present. */
  hasDefault: boolean;
  /**
   * `export * from "<spec>"` specifiers, unresolved. The caller follows
   * relative ones; external or unresolvable ones make a missing name
   * unverifiable rather than drift. `export *` never re-exports the
   * default, so `#default` stays decidable either way.
   */
  starFrom: string[];
  /**
   * The export set cannot be enumerated (`module.exports = someValue`,
   * `export = foo`, computed/spread keys, ...): a named symbol may
   * exist that this scan cannot see, so it must not be flagged.
   */
  unverifiable: boolean;
}

const ID_SRC = String.raw`[$_\p{L}][$_\p{L}\p{N}\u200c\u200d]*`;
const ID_RE = new RegExp(`^${ID_SRC}$`, "u");

/**
 * Blank comments, string/template contents and regex literals, keeping
 * length and newlines so offsets still line up. String literal values
 * are recorded by opening-quote offset (export specifiers and
 * string-named exports need them after masking). A regex literal is
 * recognised by the previous significant token (the usual heuristic);
 * a candidate containing `<` is left alone — in .tsx that is far more
 * likely a JSX closing tag than a regex, and masking it could swallow
 * a real export later on the line.
 */
function maskJsSource(src: string): { masked: string; literals: Map<number, string> } {
  const out = src.split("");
  const literals = new Map<number, string>();
  const blank = (a: number, b: number): void => {
    for (let k = a; k < b && k < out.length; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const unescape = (raw: string): string =>
    raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/gs, (_m, esc: string) => {
      if (esc.startsWith("u{")) {
        const cp = parseInt(esc.slice(2, -1), 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      }
      if (esc.startsWith("u")) return String.fromCharCode(parseInt(esc.slice(1), 16));
      if (esc.startsWith("x")) return String.fromCharCode(parseInt(esc.slice(1), 16));
      return { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" }[esc] ?? esc;
    });
  // Each scanner returns the index just past the construct it consumed.
  const scanString = (i: number): number => {
    const quote = src[i];
    let j = i + 1;
    while (j < src.length && src[j] !== "\n") {
      if (src[j] === "\\") { j += 2; continue; }
      if (src[j] === quote) break;
      j++;
    }
    // No closing quote on the line: not a string — an apostrophe in JSX
    // text (`<p>don't</p>`). Masking to end-of-line could swallow a
    // real export; leaving it literal can only cause a miss.
    if (j >= src.length || src[j] !== quote) return i + 1;
    literals.set(i, unescape(src.slice(i + 1, j)));
    blank(i + 1, j); // keep the quotes: `from "   "` still reads as a specifier
    return j + 1;
  };
  const scanTemplate = (i: number): number => {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") { j += 2; continue; }
      if (src[j] === "`") { j++; break; }
      if (src[j] === "$" && src[j + 1] === "{") { j = scanTemplateExpr(j + 2); continue; }
      j++;
    }
    blank(i, j);
    return j;
  };
  const scanTemplateExpr = (i: number): number => {
    let depth = 1;
    let j = i;
    while (j < src.length && depth > 0) {
      const c = src[j];
      if (c === "'" || c === '"') { j = scanString(j); continue; }
      if (c === "`") { j = scanTemplate(j); continue; }
      if (c === "/" && src[j + 1] === "/") { while (j < src.length && src[j] !== "\n") j++; continue; }
      if (c === "/" && src[j + 1] === "*") {
        const end = src.indexOf("*/", j + 2);
        j = end === -1 ? src.length : end + 2;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") depth--;
      j++;
    }
    return j;
  };
  const scanRegex = (i: number): number => {
    let j = i + 1;
    let inClass = false;
    while (j < src.length && src[j] !== "\n") {
      const c = src[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "<") return -1; // JSX closing tag, not a regex (see above)
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        blank(i + 1, j);
        j++;
        while (j < src.length && /[a-z]/i.test(src[j])) j++; // flags
        return j;
      }
      j++;
    }
    return -1;
  };
  const REGEX_AFTER_KEYWORD = new Set([
    "return", "typeof", "case", "delete", "void", "in", "of", "new",
    "yield", "await", "do", "else", "instanceof", "throw",
  ]);
  let i = 0;
  if (src.startsWith("#!")) { // hashbang: not code
    while (i < src.length && src[i] !== "\n") i++;
    blank(0, i);
  }
  let prev: string | null = null; // last significant token: char, keyword, or "id"/"num"/"str"
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && src[i + 1] === "/") {
      const start = i;
      while (i < src.length && src[i] !== "\n") i++;
      blank(start, i);
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "'" || c === '"') { i = scanString(i); prev = "str"; continue; }
    if (c === "`") { i = scanTemplate(i); prev = "str"; continue; }
    if (c === "/") {
      const regexAllowed = prev === null || REGEX_AFTER_KEYWORD.has(prev) ||
        "(,=:[!&|?{};+-*%<>^~".includes(prev);
      const end = regexAllowed ? scanRegex(i) : -1;
      if (end !== -1) { i = end; prev = "str"; continue; }
      prev = "/"; i++; continue; // division
    }
    if (/[$_\p{L}]/u.test(c)) {
      let j = i + 1;
      while (j < src.length && /[$_\p{L}\p{N}\u200c\u200d]/u.test(src[j])) j++;
      const word = src.slice(i, j);
      prev = REGEX_AFTER_KEYWORD.has(word) ? word : "id";
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[0-9a-fA-FxXoObBeE._]/.test(src[j])) j++;
      prev = "num"; i = j; continue;
    }
    prev = c;
    i++;
  }
  return { masked: out.join(""), literals };
}

/** Index of the bracket matching `text[open]`, or -1. Strings are masked. */
function matchingBracket(text: string, open: number): number {
  const pairs: Record<string, string> = { "{": "}", "[": "]", "(": ")" };
  const close = pairs[text[open]];
  if (!close) return -1;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === close && --depth === 0) return i;
  }
  return -1;
}

/** Split on commas at bracket depth 0. Returns [text, offset] pairs. */
function splitTopLevel(text: string): Array<[string, number]> {
  const parts: Array<[string, number]> = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push([text.slice(last, i), last]);
      last = i + 1;
    }
  }
  parts.push([text.slice(last), last]);
  return parts;
}

/** First `=` or `:` at bracket depth 0, as [index, char] (index -1: none). */
function topLevelAssignOrColon(text: string): [number, string] {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (depth === 0 && (c === "=" || c === ":")) {
      if (c === "=" && text[i + 1] === ">") { i++; continue; } // arrow, not a default
      return [i, c];
    }
  }
  return [-1, ""];
}

/** Binding names introduced by a destructuring pattern (`{a, b: c = 1}`, `[d, ...e]`). */
function patternNames(pattern: string, out: Set<string>): void {
  const text = pattern.trim();
  if (ID_RE.test(text)) { out.add(text); return; }
  const open = text[0];
  if (open !== "{" && open !== "[") return;
  const close = matchingBracket(text, 0);
  const inner = text.slice(1, close === -1 ? undefined : close);
  for (const [rawEntry] of splitTopLevel(inner)) {
    let entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.startsWith("...")) entry = entry.slice(3).trim();
    const [at, kind] = topLevelAssignOrColon(entry);
    if (open === "{" && kind === ":") {
      // `key: pattern` (key may be a string/computed — the binding is the pattern)
      patternNames(stripDefault(entry.slice(at + 1)), out);
    } else {
      patternNames(stripDefault(entry), out);
    }
  }
}
function stripDefault(entry: string): string {
  const [at, kind] = topLevelAssignOrColon(entry.trim());
  return (kind === "=" ? entry.trim().slice(0, at) : entry).trim();
}

/** Top-level keys of an object literal at `text[open] === "{"` (CJS exports). */
function objectKeys(
  text: string, open: number, literals: Map<number, string>,
  out: Set<string>,
): boolean /* fully enumerable */ {
  const close = matchingBracket(text, open);
  if (close === -1) return false;
  let enumerable = true;
  for (const [rawEntry, offset] of splitTopLevel(text.slice(open + 1, close))) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const entryAt = open + 1 + offset + (rawEntry.length - rawEntry.trimStart().length);
    if (entry.startsWith("...") || entry.startsWith("[")) { enumerable = false; continue; }
    const quote = entry[0];
    if (quote === "'" || quote === '"') {
      const name = literals.get(entryAt);
      if (name !== undefined) out.add(name); else enumerable = false;
      continue;
    }
    const m = entry.match(new RegExp(
      `^(?:get\\s+|set\\s+|async\\s+)?\\*?\\s*(${ID_SRC})\\s*(?::|=|\\(|$|\\?)`, "u"));
    if (m) out.add(m[1]);
    else if (!/^[0-9]/.test(entry)) enumerable = false;
  }
  return enumerable;
}

/**
 * Statically visible exports of one JS/TS module's source. See
 * `ModuleExports` for what is deliberately left unverifiable.
 */
export function extractExports(content: string): ModuleExports {
  const { masked, literals } = maskJsSource(normalizeContent(content));
  const names = new Set<string>();
  const starFrom: string[] = [];
  let hasDefault = false;
  let unverifiable = false;
  const literalName = (entry: string, entryAt: number): string | null => {
    const quoteAt = entry.search(/['"]/);
    if (quoteAt === -1) return null;
    return literals.get(entryAt + quoteAt) ?? null;
  };

  for (const m of masked.matchAll(/\bexport\b/g)) {
    const at = m.index;
    const before = at > 0 ? masked[at - 1] : "";
    if (before === "." || /[$\w]/.test(before)) continue; // `a.export`, not a statement
    const rest = masked.slice(at + "export".length);
    let mm: RegExpMatchArray | null;
    if (/^\s+default\b/.test(rest)) { hasDefault = true; continue; }
    if (/^\s*=(?!=)/.test(rest)) { hasDefault = true; unverifiable = true; continue; } // export = foo
    if (/^\s+as\s+namespace\b/.test(rest)) continue; // UMD global, not a module export
    if ((mm = rest.match(/^\s+(?:type(?![\w$])\s*)?\{/))) {
      const open = at + "export".length + mm[0].length - 1;
      const close = matchingBracket(masked, open);
      if (close === -1) { unverifiable = true; continue; }
      for (const [rawEntry, offset] of splitTopLevel(masked.slice(open + 1, close))) {
        const entry = rawEntry.trim();
        if (!entry) continue;
        const entryAt = open + 1 + offset + (rawEntry.length - rawEntry.trimStart().length);
        // `foo`, `foo as bar`, `type Foo as Bar`, `"str" as bar`, `foo as "str"`, `foo as default`
        const body = entry.replace(/^type\s+(?=[^:])/, "");
        const asAt = body.search(/\s+as\s+/);
        const exported = (asAt === -1 ? body : body.slice(asAt).replace(/^\s+as\s+/, "")).trim();
        if (exported === "default") { hasDefault = true; continue; }
        if (ID_RE.test(exported)) { names.add(exported); continue; }
        const name = literalName(exported, entryAt + (entry.length - body.length) +
          (asAt === -1 ? 0 : body.length - exported.length));
        if (name !== null) names.add(name);
        else unverifiable = true;
      }
      continue;
    }
    // `export type * as ns from` / `export type * from` (TS >= 5.0):
    // the `type` modifier changes nothing about which names exist.
    if ((mm = rest.match(new RegExp(
      `^\\s*(?:type(?![\\w$])\\s*)?\\*\\s+as\\s+(${ID_SRC})\\s+from\\b`, "u")))) {
      names.add(mm[1]);
      continue;
    }
    if ((mm = rest.match(/^\s*(?:type(?![\w$])\s*)?\*\s+from\s*(['"])/))) {
      const quoteAt = at + "export".length + mm[0].length - 1;
      const spec = literals.get(quoteAt);
      if (spec !== undefined) starFrom.push(spec);
      else unverifiable = true;
      continue;
    }
    if (/^\s*(?:type(?![\w$])\s*)?\*/.test(rest)) { unverifiable = true; continue; }
    // Declarations: export [declare] [abstract] [async] function*/class/
    // const/let/var/interface/type/enum/namespace ...
    const decl = rest.match(new RegExp(
      String.raw`^\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?` +
      String.raw`(?:(function)\s*\*|(function|class|const\s+enum|enum|interface|namespace|type|const|let|var)(?![\w$]))\s*`, "u"));
    if (!decl) continue; // `export` as a method/property name, etc.
    const kind = (decl[1] ?? decl[2]).replace(/\s+/g, " ");
    let pos = at + "export".length + decl[0].length;
    if (kind !== "const" && kind !== "let" && kind !== "var") {
      const name = masked.slice(pos).match(new RegExp(`^(${ID_SRC})`, "u"));
      if (name) names.add(name[1]);
      continue;
    }
    // Declarator list: `export const a = f(1, 2), { b } = c, d: T = 3;`
    for (;;) {
      while (pos < masked.length && /\s/.test(masked[pos])) pos++;
      if (masked[pos] === "{" || masked[pos] === "[") {
        const close = matchingBracket(masked, pos);
        if (close === -1) { unverifiable = true; break; }
        patternNames(masked.slice(pos, close + 1), names);
        pos = close + 1;
      } else {
        const name = masked.slice(pos).match(new RegExp(`^(${ID_SRC})`, "u"));
        if (!name) break;
        names.add(name[1]);
        pos += name[1].length;
      }
      // Skip the type annotation / initializer to the next top-level
      // comma (another declarator) or the end of the statement. A
      // comma whose next token cannot start a declarator (generic
      // argument lists `f<Foo, Bar>()`, etc.) is part of the
      // initializer, not a declarator separator.
      let depth = 0;
      let nextDeclarator = false;
      while (pos < masked.length) {
        const c = masked[pos];
        if (c === "{" || c === "[" || c === "(") depth++;
        else if (c === "}" || c === "]" || c === ")") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && c === ";") { pos++; break; }
        else if (depth === 0 && c === ",") {
          const after = masked.slice(pos + 1);
          const cand = after.match(new RegExp(String.raw`^\s*(${ID_SRC}|\{|\[)`, "u"));
          const valid = cand !== null && (cand[1] === "{" || cand[1] === "[" ||
            /^\s*(?::|=|;|,|\n|$)/.test(after.slice(cand[0].length)));
          if (valid) { pos++; nextDeclarator = true; break; }
        } else if (depth === 0 && c === "\n") {
          // ASI: a fresh statement on the next line ends the declaration.
          const nextLine = masked.slice(pos + 1).match(/^[^\S\n]*(\S[^\n]*)/);
          if (nextLine && /^(export|import|const|let|var|function|class)\b/.test(nextLine[1]))
            break;
        }
        pos++;
      }
      if (!nextDeclarator) break;
    }
  }

  // CommonJS shapes (also what TS compiles `export =` / re-exports to).
  for (const m of masked.matchAll(/\bmodule\s*\.\s*exports\s*=(?!=)\s*/g)) {
    hasDefault = true;
    const pos = m.index + m[0].length;
    if (masked[pos] === "{") {
      if (!objectKeys(masked, pos, literals, names)) unverifiable = true;
    } else unverifiable = true; // module.exports = someValue: names unknowable
  }
  for (const m of masked.matchAll(
    new RegExp(String.raw`(?<![\w$.])exports\s*\.\s*(${ID_SRC})\s*=(?!=)`, "gu")))
    names.add(m[1]);
  for (const m of masked.matchAll(
    new RegExp(String.raw`\bmodule\s*\.\s*exports\s*\.\s*(${ID_SRC})\s*=(?!=)`, "gu")))
    names.add(m[1]);
  for (const m of masked.matchAll(
    /\b(?:module\s*\.\s*)?exports\s*\[\s*(['"])/g)) {
    const name = literals.get(m.index + m[0].length - 1);
    if (name !== undefined) names.add(name);
    else unverifiable = true;
  }
  for (const m of masked.matchAll(
    /\bObject\s*\.\s*defineProperty\s*\(\s*(?:module\s*\.\s*)?exports\s*,\s*(['"])/g)) {
    const name = literals.get(m.index + m[0].length - 1);
    if (name !== undefined) names.add(name);
    else unverifiable = true;
  }
  for (const m of masked.matchAll(
    /\bObject\s*\.\s*assign\s*\(\s*(?:module\s*\.\s*)?exports\s*,\s*/g)) {
    const pos = m.index + m[0].length;
    if (masked[pos] === "{") {
      if (!objectKeys(masked, pos, literals, names)) unverifiable = true;
    } else unverifiable = true;
  }
  for (const m of masked.matchAll(/\b__exportStar\s*\(\s*require\s*\(\s*(['"])/g)) {
    const spec = literals.get(m.index + m[0].length - 1);
    if (spec !== undefined) starFrom.push(spec);
    else unverifiable = true;
  }
  return { names, hasDefault, starFrom, unverifiable };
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
  // angular/angular runs `pnpm bazel test ...`: @bazel/bazelisk ships
  // both `bazelisk` and `bazel` binaries (its own scripts call `bazel`).
  "@bazel/bazelisk": "bazel",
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
    const pkg = parseJsonText(readFileSync(join(dir, "package.json"), "utf8")) as {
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
        const cfg = parseJsonText(readFileSync(path, "utf8")) as {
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
        const cfg = parseJsonText(readFileSync(join(dir, "project.json"), "utf8")) as {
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
      const cfg = parseJsonText(readFileSync(nxJson, "utf8")) as {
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
 * Make targets from a Makefile, for `make <target>` references — the
 * non-JS counterpart of `missing-script`: AGENTS.md files in C/Go/Rust
 * repos document `make test` / `make build`, and a renamed target is
 * exactly the drift this linter exists to catch. Precision rules,
 * mirroring turbo/nx: anything that could define a target we cannot
 * enumerate makes the file `unverifiable` and nothing is flagged —
 * a variable-expanded target list (`$(TARGETS):`), `$(eval ...)`, or an
 * `include` we cannot follow literally (glob/variable/missing; literal
 * existing includes are followed, cycle-safe). Targets inside
 * conditionals are collected anyway (collecting can only miss drift,
 * never invent it). `.PHONY:` prerequisites count as defined: GNU make
 * exits 0 for a phony target with no recipe. Pattern rules (`test-%:`)
 * are kept as patterns and satisfy matching names.
 */
interface MakeInfo {
  targets: Set<string>;
  patterns: string[];
  unverifiable: boolean;
}
/** GNU make's search order: the first of these present wins, the rest are ignored. */
const MAKEFILE_NAMES = ["GNUmakefile", "makefile", "Makefile"];

function parseMakefile(file: string, seen: Set<string>, depth: number): MakeInfo {
  const info: MakeInfo = { targets: new Set(), patterns: [], unverifiable: false };
  let content: string;
  try { content = readFileSync(file, "utf8"); }
  catch { info.unverifiable = true; return info; }
  // Join continuation lines first (a target list may wrap); recipes are
  // tab-led and dropped below either way.
  const lines = content.replace(/\\\r?\n/g, " ").split("\n");
  let inDefine = false;
  for (const rawLine of lines) {
    if (rawLine.startsWith("\t")) continue; // recipe
    // Strip comments (`#` unless escaped); recipe lines already gone.
    const line = rawLine.replace(/(?<!\\)#.*$/, "").trim();
    if (!line) continue;
    if (inDefine) { if (/^endef\b/.test(line)) inDefine = false; continue; }
    if (/^define\b/.test(line)) { inDefine = true; continue; }
    const include = line.match(/^(-?include|sinclude)\s+(.+)$/);
    if (include) {
      for (const inc of include[2].split(/\s+/).filter(Boolean)) {
        if (/[$*?[\]]/.test(inc) || depth >= 8) { info.unverifiable = true; continue; }
        const incPath = resolve(dirname(file), inc);
        if (!existsSync(incPath) || !statSync(incPath).isFile()) {
          // A missing include may be generated before make runs
          // (configure output); its targets are unknowable here.
          info.unverifiable = true;
          continue;
        }
        if (seen.has(incPath)) continue;
        seen.add(incPath);
        const sub = parseMakefile(incPath, seen, depth + 1);
        for (const t of sub.targets) info.targets.add(t);
        info.patterns.push(...sub.patterns);
        if (sub.unverifiable) info.unverifiable = true;
      }
      continue;
    }
    if (line.includes("$(eval") || line.includes("${eval")) { info.unverifiable = true; continue; }
    // Variable assignment (`VAR =`, `:=`, `::=`, `?=`, `+=`, `!=`, with
    // export/override/private prefixes). A target-specific assignment
    // (`test: VAR = x`) does not match: after `test:` comes a name, not
    // `=` — it falls through to the rule parse and `test` counts.
    if (/^(?:export\s+|override\s+|private\s+|unexport\s+)*[A-Za-z0-9_.-]+\s*(?:::?=|\?=|\+=|!=|=)/.test(line))
      continue;
    if (/^(?:ifeq|ifneq|ifdef|ifndef|else|endif|vpath|unexport|export)\b/.test(line)) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const lhs = line.slice(0, colon).trim();
    if (!lhs) continue;
    if (lhs === ".PHONY") {
      // Prerequisites of .PHONY are defined names (see header comment);
      // a variable there could name anything.
      const rhs = line.slice(colon + 1).replace(/^:/, "");
      for (const t of rhs.split(/\s+/).filter(Boolean)) {
        if (t.includes("$")) info.unverifiable = true;
        else info.targets.add(t);
      }
      continue;
    }
    if (lhs.startsWith(".")) continue; // other special targets define no plain names
    for (const t of lhs.split(/\s+/).filter(Boolean)) {
      if (t.includes("$")) info.unverifiable = true; // `$(TARGETS):`, `build-$(ENV):`
      else if (t.includes("%")) info.patterns.push(t);
      else info.targets.add(t);
    }
  }
  return info;
}

/** The Makefile GNU make would read in `dir`, or null when there is none. */
function makefileIn(dir: string): string | null {
  for (const name of MAKEFILE_NAMES) {
    const p = join(dir, name);
    try { if (statSync(p).isFile()) return p; } catch { /* absent */ }
  }
  return null;
}

/** Source extensions GNU make's implicit rules can build a bare name from (`make prog` ← prog.c). */
const IMPLICIT_SOURCES = [".c", ".cc", ".cpp", ".C", ".o", ".s", ".S", ".f", ".F", ".y", ".l", ".sh"];

/**
 * Suffix index of every path in the repo (files and directories), for
 * `missing-path`: rule files routinely reference paths relative to the
 * directory under discussion (`vs/workbench/browser/`, bare `interface.ts`
 * under a `src/` heading), not relative to the rule file or root. A
 * reference that exists *somewhere* in the repo is not drift; one that
 * exists nowhere is. Fixture/snapshot paths only satisfy references that
 * themselves point into fixtures, so a deleted real file is not masked by
 * a test fixture with the same suffix — with one exception: a *bare*
 * reference (single segment, `width.toml`, `pass/`) is shorthand for the
 * file/dir under discussion, which in formatter/parser repos is a
 * fixture case (oxc-project/oxc cites fixture basenames throughout its
 * crate guides); a bare name is already satisfied by any same-named
 * file anywhere, so excluding fixtures there bought no precision and
 * cost many warnings. Paths under generated segments are weak the same
 * way: they satisfy bare references and references pointing into
 * generated dirs, never a multi-segment source reference that a stale
 * build could mask.
 */
const FIXTURE_SEGMENTS = new Set(["__fixtures__", "__snapshots__", "fixtures"]);
const WEAK_SEGMENTS = new Set([
  ...FIXTURE_SEGMENTS, ...GENERATED_ANYWHERE,
  "build", "out", "target", "vendor", "generated", "tmp", ".tmp",
]);

interface PathIndex {
  suffix: Map<string, number>;
  /** Every repo-relative path seen (files and directories). */
  paths: Set<string>;
  /** True when the inventory hit its cap: moved-file heuristics disable. */
  truncated: boolean;
}

function buildPathIndex(root: string): PathIndex {
  const index = new Map<string, number>(); // suffix -> 1 = real path, 2 = weak (fixture/generated) path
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
    const flag = segs.some((s) => WEAK_SEGMENTS.has(s)) ? 2 : 1;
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
      // Descend into generated-named dirs (dist/, coverage/, target/, ...)
      // for the index, marking everything under them weak (flag 2): a
      // real source tree can live under such a name — oxc's conformance
      // fixtures are in `tasks/coverage/misc/pass/`, and skipping
      // `coverage` wholesale made bare `pass/`/`fail/` references warn
      // even though the dirs exist. node_modules/.git/.venv stay
      // unindexed: huge, and never the referent of a rule-file path.
      if (e.name === "node_modules" || e.name === ".git" || e.name === ".venv") continue;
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
  // A `path#symbol` reference is opt-in and unambiguous — nobody writes
  // one by accident — so a vanished export is an error like a dead link.
  // Anything the static scan cannot decide is never flagged at all.
  "missing-symbol": "error",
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
    // A manager name that is really a module specifier (`bun:test`) or
    // the head of a backticked command (`bun test`, `npm test`) is not a
    // package-manager slot: oven-sh/bun's "Never use `bun test`" forbids
    // a command, and its test rules' "Use `bun:test`" names a module —
    // reading both as manager slots manufactured a conflict. A slot is
    // the bare name, or the name alone in backticks, not followed by
    // `:`/`-` (a different tool/specifier).
    const isSlot = (m: RegExpMatchArray, openTick: string, closeTick: string): boolean => {
      const after = text[m.index! + m[0].length] ?? "";
      if (after === ":" || after === "-") return false;
      if (openTick && closeTick !== "`") return false; // `bun test`: a command
      return true;
    };
    for (const neg of text.matchAll(/\b(?:never|do not|don't|must not|avoid|forbidden)\b[^.\n]{0,40}?\b(?:use\s+|using\s+)?(`?)(npm|pnpm|yarn|bun)(`?)\b/gi)) {
      if (!isSlot(neg, neg[1], neg[3])) continue;
      const value = neg[2].toLowerCase();
      if (!out.pkgNegative.some((x) => x.line === line && x.value === value))
        out.pkgNegative.push({ line, value });
    }
    // Positive slot is independent: "Use pnpm. Never run npm test." carries
    // both. A "use X" immediately governed by a negation is not positive.
    for (const pos of text.matchAll(/\b(?:use|using|prefer|package manager(?:\s+is)?\s*[:：]?)\s+(`?)(npm|pnpm|yarn|bun)(`?)\b/gi)) {
      if (!isSlot(pos, pos[1], pos[3])) continue;
      const before = text.slice(Math.max(0, pos.index - 24), pos.index);
      if (/\b(?:never|do not|don't|must not|avoid|forbidden|not)\b[^.]*$/i.test(before)) continue;
      out.pkgPositive.push({ line, value: pos[2].toLowerCase() });
      break;
    }
    const slot = text.match(/^\s*(?:[-*]\s*)?(?:package manager|包管理器)\s*[:：]\s*(`?)(npm|pnpm|yarn|bun)(`?)/i);
    if (slot && isSlot(slot, slot[1], slot[3]) &&
        !out.pkgPositive.some((x) => x.line === line))
      out.pkgPositive.push({ line, value: slot[2].toLowerCase() });
    // Polarity governs only tokens it actually reaches: a token shortly
    // after the polarity word in the same clause ("never run `npm
    // test`"), or immediately before it ("`npm test` is required").
    // Whole-line assignment flagged oven-sh/bun: a root line containing
    // "...must be freed..." made every backticked token on the line
    // (`Drop`, mentioned far earlier) "required", contradicting the
    // nested arena rule "Don't rely on `Drop`".
    const negWords = [...text.matchAll(/\b(?:never|do not|don't|must not|avoid|forbidden)\b/gi)];
    const posWords = [...text.matchAll(/\b(?:always|must|required)\b/gi)];
    const governed = (words: RegExpMatchArray[], start: number, end: number): boolean =>
      words.some((w) => {
        const wEnd = w.index! + w[0].length;
        if (start >= wEnd && start - wEnd <= 60)
          return !/[.;]\s/.test(text.slice(wEnd, start));
        if (end <= w.index! && w.index! - end <= 12)
          return !/[.;]\s/.test(text.slice(end, w.index!));
        return false;
      });
    for (const m of text.matchAll(/`([^`]{3,80})`/g)) {
      const token = m[1].trim().toLowerCase().replace(/\s+/g, " ");
      if (!token) continue;
      const start = m.index!;
      const end = start + m[0].length;
      const polarity = governed(negWords, start, end) ? out.forbidden
        : governed(posWords, start, end) ? out.required : null;
      if (polarity && !polarity.has(token)) polarity.set(token, line);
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
  const makeCache = new Map<string, MakeInfo>();

  const scriptExists = (ref: Reference, ruleDir: string): boolean | null => {
    // Returns null when the reference cannot be resolved confidently (never flag).
    const scope = ref.scope ?? { type: "default" as const };
    const has = (pkgs: Array<Pkg | null>): boolean | null => {
      const real = pkgs.filter((p): p is Pkg => p !== null);
      if (!real.length) return null;
      // Run-less form (`pnpm tsx`) may invoke a dependency binary, not a script.
      return real.some((p) => p.scripts.has(ref.value) || (ref.runless && p.bins.has(ref.value)));
    };
    if (ref.runner === "make") {
      const infoFor = (file: string): MakeInfo => {
        let info = makeCache.get(file);
        if (!info) { info = parseMakefile(file, new Set([file]), 0); makeCache.set(file, info); }
        return info;
      };
      // Does this Makefile (in `dir`) satisfy the target, refute it, or
      // leave it undecidable? An existing file/dir of the same name is
      // "up to date" for GNU make, and a same-stem source can be built
      // by implicit rules — both satisfy without any rule.
      const verdict = (dir: string, file: string): boolean | null => {
        if (existsSync(join(dir, ref.value))) return true;
        if (IMPLICIT_SOURCES.some((ext) => existsSync(join(dir, ref.value + ext)))) return true;
        const info = infoFor(file);
        if (info.targets.has(ref.value)) return true;
        if (info.patterns.some((p) => {
          const [pre, post] = p.split("%");
          return ref.value.startsWith(pre) && ref.value.endsWith(post ?? "") &&
            ref.value.length > pre.length + (post?.length ?? 0);
        })) return true;
        return info.unverifiable ? null : false;
      };
      const resolveDir = (d: string): string | null =>
        d.includes("$") || d.startsWith("~") || d.startsWith("/") ? null
        : existsSync(resolve(ruleDir, d)) ? resolve(ruleDir, d) : resolve(root, d);
      if (ref.makefile) {
        // `-f` is read relative to the `-C`/`cd` directory when given.
        const base = scope.type === "dir" ? resolveDir(scope.dir) : ruleDir;
        if (base === null || ref.makefile.includes("$") ||
            ref.makefile.startsWith("/") || ref.makefile.startsWith("~")) return null;
        const file = existsSync(resolve(base, ref.makefile))
          ? resolve(base, ref.makefile) : resolve(root, ref.makefile);
        if (!existsSync(file)) return null; // generated makefile: cannot judge
        return verdict(dirname(file), file);
      }
      if (scope.type === "dir") {
        const dir = resolveDir(scope.dir);
        if (dir === null || !existsSync(dir)) return null;
        const file = makefileIn(dir);
        // No Makefile in the targeted dir: it may be generated
        // (autotools) or the target built implicitly — never flag.
        return file ? verdict(dir, file) : null;
      }
      // Untargeted: the command is run from the rule file's directory or
      // the repo root, so every Makefile on that ancestor chain counts;
      // any one defining the target satisfies it. No Makefile anywhere
      // on the chain means a generated one may define it — no flag.
      let sawMakefile = false;
      let undecidable = false;
      for (let dir = resolve(ruleDir); ; dir = dirname(dir)) {
        const file = makefileIn(dir);
        if (file) {
          sawMakefile = true;
          const v = verdict(dir, file);
          if (v === true) return true;
          if (v === null) undecidable = true;
        }
        if (dir === root) break;
        const parent = dirname(dir);
        if (parent === dir || !dir.startsWith(root)) break;
      }
      return sawMakefile && !undecidable ? false : null;
    }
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
    // Weak (fixture/generated) paths satisfy references that point into
    // weak dirs, and bare single-segment references (fixture-case
    // shorthand); see WEAK_SEGMENTS.
    const wantWeak = !clean.includes("/") ||
      clean.split("/").some((s) => WEAK_SEGMENTS.has(s));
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
      return wantWeak ? flags !== 0 : (flags & 1) !== 0;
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
      // Rename suggestions must point at real source, not a fixture copy
      // or a stale build artifact under dist//coverage//target/.
      if (p.split("/").some((seg) => WEAK_SEGMENTS.has(seg))) continue;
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
  // ------------------------------------------------ symbol checks
  // `path#symbol`: the file must still export the symbol. Resolution
  // mirrors the path rules — exact (rule-file dir, then root) first,
  // then module variants (extensionless, directory index, compiled
  // `.js` -> `.ts`), then, for code-span paths only, the exists-
  // somewhere suffix index. Links stay strict. When several files
  // could be meant, the symbol only has to exist in one of them; it is
  // flagged only when every candidate definitively lacks it and none
  // is unverifiable (`export *` to a package, dynamic CJS, ...).
  const MODULE_EXTS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs", ".cts"];
  /** Candidate file paths for a module reference, as written first. */
  const moduleVariants = (p: string): string[] => {
    if (JS_MODULE_EXT_RE.test(p)) {
      const variants = [p];
      if (/\.(?:js|mjs|cjs)$/i.test(p))
        for (const ext of [".ts", ".tsx", ".mts"])
          variants.push(p.replace(/\.(?:js|mjs|cjs)$/i, ext));
      return variants;
    }
    if (/\.[A-Za-z0-9]+$/.test(p)) return [p]; // .py/.json/...: unsupported, exact only
    return [p, ...MODULE_EXTS.map((e) => p + e),
      ...MODULE_EXTS.map((e) => `${p}/index${e}`)];
  };
  const isFile = (p: string): boolean => {
    try { return statSync(p).isFile(); } catch { return false; }
  };
  /** Existing file for an absolute candidate, honouring NFD storage. */
  const existingFile = (p: string): string | null =>
    isFile(p) ? p : isFile(p.normalize("NFD")) ? p.normalize("NFD") : null;

  const exportsCache = new Map<string, ModuleExports | null>();
  const readExports = (abs: string): ModuleExports | null => {
    if (!exportsCache.has(abs)) {
      try { exportsCache.set(abs, extractExports(readFileSync(abs, "utf8"))); }
      catch { exportsCache.set(abs, null); } // unreadable: unverifiable, never flag
    }
    return exportsCache.get(abs)!;
  };
  interface ResolvedExports { names: Set<string>; hasDefault: boolean; unverifiable: boolean }
  /** Exports of a file with relative `export * from` chains followed. */
  const resolvedExports = (abs: string, visited: Set<string>): ResolvedExports => {
    const parsed = readExports(abs);
    if (!parsed) return { names: new Set(), hasDefault: false, unverifiable: true };
    const out: ResolvedExports = {
      names: new Set(parsed.names), hasDefault: parsed.hasDefault,
      unverifiable: parsed.unverifiable,
    };
    for (const spec of parsed.starFrom) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        out.unverifiable = true; // package re-export: cannot enumerate offline
        continue;
      }
      const base = resolve(dirname(abs), spec);
      const target = moduleVariants(base).map(existingFile).find((f) => f !== null);
      if (!target || !(target.startsWith(root + sep))) {
        out.unverifiable = true; // broken/external re-export is not this rule's drift
        continue;
      }
      if (visited.has(target)) continue; // re-export cycle
      const sub = resolvedExports(target, new Set([...visited, target]));
      for (const n of sub.names) out.names.add(n);
      out.unverifiable ||= sub.unverifiable;
      // `export *` never re-exports the default: sub.hasDefault ignored.
    }
    return out;
  };

  /** Unique closest export name (edit distance), or null when not obvious. */
  const similarExport = (symbol: string, names: Set<string>): string | null => {
    const distance = (a: string, b: string): number => {
      let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
      for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++)
          cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1,
            prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
      return prev[b.length];
    };
    let best: string | null = null;
    let bestDist = Infinity;
    let tied = false;
    for (const name of names) {
      const d = name.toLowerCase() === symbol.toLowerCase()
        ? 0 : distance(symbol, name);
      if (d < bestDist) { best = name; bestDist = d; tied = false; }
      else if (d === bestDist) tied = true;
    }
    const threshold = Math.max(1, Math.floor(symbol.length / 3));
    return best !== null && !tied && bestDist <= threshold ? best : null;
  };

  /**
   * Emit `missing-symbol` when none of `files` (absolute paths) exports
   * the referenced symbol and the answer is decidable. `written` is the
   * path as referenced; the message names the resolved file when there
   * is exactly one.
   */
  const checkSymbol = (
    rel: string, ref: Reference, written: string, files: string[],
  ): void => {
    const sev = severityFor("missing-symbol");
    if (sev === "off" || !ref.symbol || !files.length) return;
    const fullRef = `${written}#${ref.symbol}`;
    const unsupported = files.every((f) => !JS_MODULE_EXT_RE.test(f)) &&
      /\.[A-Za-z0-9]+$/.test(written) && !JS_MODULE_EXT_RE.test(written);
    if (unsupported) {
      diagnostics.push({ file: rel, line: ref.line, rule: "missing-symbol",
        severity: sev, symbol: ref.symbol, reference: fullRef,
        message: `Symbol reference "${fullRef}" cannot be verified: only JS/TS files ` +
          `(.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs, or extensionless) support symbol checks` });
      return;
    }
    const results = files.map((f) => resolvedExports(f, new Set([f])));
    const found = ref.symbol === "default"
      ? results.some((r) => r.hasDefault)
      : results.some((r) => r.names.has(ref.symbol!));
    if (found) return;
    // `#default` is decidable even with `export *` (never re-exported);
    // a named symbol behind an unverifiable export set may still exist.
    if (ref.symbol !== "default" && results.some((r) => r.unverifiable)) return;
    if (ref.symbol === "default" && files.some((f) => readExports(f) === null))
      return; // an unreadable candidate might hold the default export
    const allNames = new Set<string>();
    for (const r of results) for (const n of r.names) allNames.add(n);
    if (results.some((r) => r.hasDefault)) allNames.add("default");
    const similar = similarExport(ref.symbol, allNames);
    const where = files.length === 1
      ? `"${relative(root, files[0]).split(sep).join("/")}"`
      : `any of the ${files.length} files matching "${written}"`;
    diagnostics.push({ file: rel, line: ref.line, rule: "missing-symbol",
      severity: sev, symbol: ref.symbol, reference: fullRef,
      message: `Symbol "${ref.symbol}" is not exported by ${where}` +
        (similar ? ` — did you mean "${similar}"?` : "") });
  };

  /**
   * Files a symbol reference could mean via the exists-somewhere suffix
   * index (code-span paths only). Empty when the index is truncated or
   * the match is a directory without an index module: unverifiable.
   */
  const suffixCache = new Map<string, string[]>();
  const suffixSymbolFiles = (clean: string): string[] => {
    const cached = suffixCache.get(clean);
    if (cached) return cached;
    const files = suffixSymbolFilesUncached(clean);
    suffixCache.set(clean, files);
    return files;
  };
  const suffixSymbolFilesUncached = (clean: string): string[] => {
    const index = getPathIndex();
    if (index.truncated) return [];
    const wantFixture = clean.split("/").some((s) => FIXTURE_SEGMENTS.has(s));
    const variants = moduleVariants(clean);
    const out = new Set<string>();
    for (const p of index.paths) {
      if (!wantFixture && p.split("/").some((s) => FIXTURE_SEGMENTS.has(s))) continue;
      if (!variants.some((v) => p === v || p.endsWith(`/${v}`))) continue;
      const abs = join(root, p);
      const file = existingFile(abs);
      if (file) { out.add(file); continue; }
      // A matched directory means its index module, if it has one.
      for (const ext of MODULE_EXTS) {
        const idx = existingFile(join(abs, `index${ext}`));
        if (idx) { out.add(idx); break; }
      }
    }
    return [...out].sort();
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
                : ref.runner === "make"
                  ? `Make target "${ref.value}" is not defined in the relevant Makefile`
                  : `Script "${ref.value}" is not defined in the relevant package.json`,
            reference: ref.value });
      } else {
        const fullRef = ref.symbol ? `${ref.value}#${ref.symbol}` : ref.value;
        if (ref.symbol && ignoredRef(fullRef)) continue;
        if (matchesAny(config.ignorePaths, ref.value) ||
            (ref.symbol && matchesAny(config.ignorePaths, fullRef))) continue;
        if (ownSlug && ref.value === ownSlug && !ref.symbol) continue; // `vercel/next.js` naming this repo
        const rule: RuleId = ref.kind === "link" ? "dead-link" : "missing-path";
        const sev = severityFor(rule);
        if (sev === "off" && !ref.symbol) continue;
        const candidates = [resolve(dirname(file), ref.value), resolve(root, ref.value)];
        // Same path in NFD form: the file may be stored decomposed even
        // though the (NFC-normalised) reference is composed.
        const exactExists = candidates.some(
          (c) => existsSync(c) || existsSync(c.normalize("NFD")));
        if (exactExists) {
          if (ref.symbol) {
            // A reference escaping the root names a sibling checkout,
            // not this repo's contract: its exports are not checked.
            const inside = candidates.filter(
              (c) => c === root || c.startsWith(root + sep));
            // Exact-as-written at either location beats a variant at
            // the other; variants then cover directory index modules.
            // A directory with no index module is unverifiable.
            const files = inside.map(existingFile).filter((f): f is string => f !== null);
            const chosen = files[0] ?? inside
              .flatMap((c) => moduleVariants(c).slice(1).map(existingFile))
              .find((f) => f !== null);
            if (chosen) checkSymbol(rel, ref, ref.value, [chosen]);
          }
          continue;
        }
        if (ref.symbol) {
          // Module variants at the exact locations: extensionless and
          // directory-index references, compiled `.js` citing `.ts`.
          const variantFiles = candidates
            .filter((c) => c === root || c.startsWith(root + sep))
            .flatMap((c) => moduleVariants(c).slice(1).map(existingFile))
            .filter((f): f is string => f !== null);
          if (variantFiles.length) {
            checkSymbol(rel, ref, ref.value, [variantFiles[0]]);
            continue;
          }
        }
        const clean = ref.value.replace(/\/$/, "").replace(/^(\.\/|\.\.\/)+/, "");
        // References escaping the repo root point at a sibling checkout
        // (`../../../vscode-tools/...`) — not this repo's contract. Unless
        // the target exists inside the repo, which smells like one `../` too many.
        const escapesRoot = !candidates[0].startsWith(root + sep) && candidates[0] !== root;
        if (escapesRoot && !existsSomewhere(clean)) continue;
        // missing-path (warn) means "exists nowhere in the repo": references
        // are usually relative to the directory under discussion. dead-link
        // (error) stays strict — Markdown links have defined semantics.
        if (ref.kind === "path" && existsSomewhere(clean)) {
          if (ref.symbol && !escapesRoot) {
            const files = suffixSymbolFiles(clean);
            if (files.length) checkSymbol(rel, ref, ref.value, files);
            // No resolvable file (directory, truncated index): the path
            // exists somewhere, the symbol is unverifiable — no flag.
          }
          continue;
        }
        // Multi-segment slash tokens with no extension whose first segment is
        // not a root entry are prose/imports/refs (input/output, next/link,
        // origin/main, actions/checkout), not root-relative paths. A symbol
        // reference is explicit enough to bypass this guard.
        const cleanNoSlash = clean.replace(/\/$/, "");
        if (!ref.symbol && !PATH_EXT.test(cleanNoSlash) && cleanNoSlash.includes("/")) {
          const first = cleanNoSlash.split("/")[0];
          if (!existsSync(join(root, first))) continue;
        }
        if (sev === "off") continue; // symbol ref whose path rule is off
        const suggestion = suggestionFor(rel, ref.value);
        diagnostics.push({ file: rel, line: ref.line, rule, severity: sev,
          message: `Referenced path "${fullRef}" does not exist` + (suggestion
            ? suggestion.source === "git-rename"
              ? ` — git history shows it moved to "${suggestion.target}"` +
                // --fix never rewrites symbol references: which symbol the
                // moved file exports under is a human decision.
                (ref.symbol ? " (symbol references are never auto-fixed)"
                  : " (run with --fix to update)")
              : suggestion.source === "moved-file"
                ? ` — a file with that name exists at "${suggestion.target}" (moved?)`
                : ` — a same-stem file exists at "${suggestion.target}"`
            : ""),
          reference: fullRef,
          ...(ref.symbol ? { symbol: ref.symbol } : {}),
          ...(suggestion ? {
            suggestion: suggestion.target,
            suggestionSource: suggestion.source,
            ...(suggestion.fix && !ref.symbol && suggestion.fix !== ref.value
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
  "missing-script": { name: "MissingScript", short: "Referenced script, task or make target is not defined", help: "Define it in the relevant package.json, task-runner config or Makefile, or update the rule file to the renamed script/target." },
  "missing-path": { name: "MissingPath", short: "Referenced path exists nowhere in the repo", help: "Update the path, or suppress with <!-- drift-ignore --> / ignorePaths if it is an example or a file users create." },
  "missing-symbol": { name: "MissingSymbol", short: "Referenced symbol is not exported by the referenced file", help: "Update the symbol reference (path#symbol) to the renamed export, restore the export, or suppress with <!-- drift-ignore --> / ignoreReferences. Only JS/TS files support symbol checks; --fix never rewrites symbol references." },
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
        ...((d.suggestion || d.symbol) ? { properties: {
          ...(d.symbol ? { symbol: d.symbol } : {}),
          ...(d.suggestion ? {
            suggestion: d.suggestion, suggestionSource: d.suggestionSource,
            ...(d.fix ? { fix: d.fix } : {}),
          } : {}),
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

export interface JunitOptions {
  /**
   * Severity threshold that fails the run — the same threshold the CLI
   * exit code uses (`--fail-on`, default `"error"`). Diagnostics below
   * it are reported as `<skipped/>`, never `<failure/>`, so a CI that
   * judges by the XML agrees with one that judges by the exit code.
   */
  failOn?: Severity;
}

/** Replace characters XML 1.0 forbids (controls, lone surrogates, FFFE/FFFF) with U+FFFD. */
function xmlSafe(value: string): string {
  let out = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    const legal = cp === 0x9 || cp === 0xa || cp === 0xd ||
      (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) ||
      (cp >= 0x10000 && cp <= 0x10ffff);
    out += legal ? ch : "\uFFFD";
  }
  return out;
}
/** Truncate by code point (never splitting a surrogate pair), marking the cut. */
function xmlTruncate(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max).join("")}… [truncated]`;
}
const xmlEscapeText = (value: string): string =>
  xmlSafe(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Attribute value: single line (whitespace collapsed), length-capped, fully escaped. */
const xmlAttr = (value: string): string =>
  xmlEscapeText(xmlTruncate(value.replace(/\s+/g, " ").trim(), 500))
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/**
 * JUnit XML report for CI test-report consumers (GitLab, Jenkins,
 * Azure DevOps) — the counterpart to SARIF for GitHub code scanning.
 * One `<testcase>` per diagnostic: `classname` is the rule file and
 * `name` is `rule: reference`, deliberately without the line number so
 * CI history/flakiness attribution survives edits that move a problem
 * up or down the file (the line lives in the failure body). Identical
 * (file, rule, reference) diagnostics are disambiguated with a ` (#n)`
 * occurrence suffix, mirroring baseline identity. A clean run emits a
 * single passing testcase so "no tests found" never masks a green run.
 * Diagnostics at/above `failOn` are `<failure/>`; warnings below the
 * threshold are `<skipped/>` with the full diagnostic in `system-out`,
 * so they stay visible without turning the report red when the CLI
 * exits 0. Counts are derived from the emitted testcases.
 */
export function formatJunit(result: LintResult, options: JunitOptions = {}): string {
  const failOn = options.failOn ?? "error";
  const seen = new Map<string, number>();
  const cases: Array<{ kind: "failure" | "skipped" | "passed"; xml: string }> =
    result.diagnostics.map((d) => {
    const key = `${d.file}\0${d.rule}\0${d.reference}`;
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    const name = `${d.rule}: ${d.reference}${occurrence > 1 ? ` (#${occurrence})` : ""}`;
    const failing = failOn === "warn" || d.severity === "error";
    const summary = `${d.file}:${d.line}  ${d.severity}  ${d.rule}  ${d.message}`;
    const body = xmlEscapeText(xmlTruncate([
      summary,
      `reference: ${d.reference}`,
      ...(d.symbol ? [`symbol: ${d.symbol}`] : []),
      ...(d.suggestion ? [`suggestion: ${d.suggestion} (${d.suggestionSource})`] : []),
      ...(d.fix ? [`fix: ${d.fix} (apply with --fix)`] : []),
      RULE_METADATA[d.rule].help,
    ].join("\n"), 4000));
    const inner = failing
      ? `      <failure message="${xmlAttr(summary)}" type="${xmlAttr(d.rule)}">${body}</failure>`
      : `      <skipped message="${xmlAttr(`${summary} — below --fail-on ${failOn}, not failing`)}"/>\n` +
        `      <system-out>${body}</system-out>`;
    return { kind: failing ? "failure" as const : "skipped" as const, xml:
      `    <testcase classname="${xmlAttr(d.file)}" name="${xmlAttr(name)}" time="0">\n${inner}\n    </testcase>` };
  });
  if (!cases.length)
    cases.push({ kind: "passed" as const, xml:
      `    <testcase classname="drift-linter" name="no drift" time="0">\n` +
      `      <system-out>${xmlEscapeText(
        `drift-linter: OK (${result.filesChecked} rule file(s) checked, no drift)`)}</system-out>\n    </testcase>` });
  const tests = cases.length;
  const failures = cases.filter((c) => c.kind === "failure").length;
  const skipped = cases.filter((c) => c.kind === "skipped").length;
  const counts = `tests="${tests}" failures="${failures}" errors="0" skipped="${skipped}"`;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites ${counts}>`,
    `  <testsuite name="drift-linter" ${counts} time="0">`,
    `    <properties>`,
    `      <property name="filesChecked" value="${result.filesChecked}"/>`,
    `      <property name="failOn" value="${failOn}"/>`,
    `    </properties>`,
    ...cases.map((c) => c.xml),
    `  </testsuite>`,
    `</testsuites>`,
  ].join("\n");
}

/**
 * Annotations GitHub displays per step, per severity. GitHub documents
 * a limit of 10 warning annotations and 10 error annotations per step
 * for Actions; anything beyond that is not shown in the UI. Emitting
 * more would silently lose diagnostics, so `formatGithubAnnotations`
 * caps each severity at this many and summarises the rest instead.
 * (The budget is per step, so other tools annotating in the same step
 * share it — run drift-linter in its own step to get the full budget.)
 */
export const GITHUB_ANNOTATION_LIMIT_PER_SEVERITY = 10;

export interface GithubAnnotationsOptions {
  /**
   * Maximum annotations emitted per severity (`error` / `warning`)
   * before the remainder is folded into one summary `::notice`.
   * Default: {@link GITHUB_ANNOTATION_LIMIT_PER_SEVERITY} (10), the
   * per-step display limit GitHub documents. Must be a non-negative
   * integer; 0 folds every diagnostic into the summary.
   */
  maxPerSeverity?: number;
}

/**
 * Escape a workflow-command message body, per GitHub's workflow
 * commands spec: `%` first (so the escapes themselves are not
 * re-escaped), then CR and LF. Without this, diagnostic text — which
 * quotes untrusted rule-file content — could inject a newline and
 * forge a second workflow command (e.g. a fake `::error` or
 * `::set-output`) into the runner log.
 */
const githubEscapeData = (value: string): string =>
  value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
/**
 * Escape a workflow-command property value (`file=`, `title=`, …):
 * the message-body escapes plus `:` and `,`, which delimit properties
 * and would otherwise let a crafted path/title truncate the property
 * list or smuggle in extra properties.
 */
const githubEscapeProperty = (value: string): string =>
  githubEscapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
/** Cap the title by code point (never splitting a surrogate pair). */
function githubTitle(rule: string, reference: string): string {
  const title = reference ? `${rule}: ${reference}` : rule;
  const chars = Array.from(title);
  return chars.length <= 200 ? title : `${chars.slice(0, 200).join("")}…`;
}

/**
 * GitHub Actions workflow-command annotations (`::error` / `::warning`),
 * one per diagnostic, so drift shows up inline on the PR diff without
 * a SARIF upload to code scanning. The annotation level reflects the
 * diagnostic's own severity, never `--fail-on`: the CLI exit code
 * alone decides whether the job goes red, exactly as with the other
 * formats. `file`/`line` properties are emitted only when the
 * diagnostic actually carries them (a line without a file would
 * annotate whatever default file GitHub picks, so it is dropped with
 * the file). All untrusted text (path, reference, message) is escaped
 * per the workflow-commands spec, so no diagnostic can forge another
 * command or break out of its property list.
 *
 * GitHub displays at most 10 error and 10 warning annotations per
 * step; beyond `maxPerSeverity` per severity, the remaining
 * diagnostics are counted in a single trailing `::notice` summary
 * (pointing at `--json` / `--sarif` for the full list) instead of
 * being silently dropped by the runner. A clean run emits one
 * `::notice` confirming no drift, mirroring the JUnit clean testcase.
 */
export function formatGithubAnnotations(
  result: LintResult, options: GithubAnnotationsOptions = {},
): string {
  const limit = options.maxPerSeverity ?? GITHUB_ANNOTATION_LIMIT_PER_SEVERITY;
  if (!Number.isInteger(limit) || limit < 0)
    throw new RangeError(`maxPerSeverity must be a non-negative integer, got ${limit}`);
  if (!result.diagnostics.length)
    return `::notice title=drift-linter::${githubEscapeData(
      `drift-linter: OK (${result.filesChecked} rule file(s) checked, no drift)`)}`;
  const shown: Record<Severity, number> = { error: 0, warn: 0 };
  const hidden: Record<Severity, number> = { error: 0, warn: 0 };
  const lines: string[] = [];
  for (const d of result.diagnostics) {
    if (shown[d.severity] >= limit) { hidden[d.severity]++; continue; }
    shown[d.severity]++;
    const command = d.severity === "error" ? "error" : "warning";
    const props: string[] = [];
    // Runtime-defensive: a hand-built LintResult may lack file/line
    // even though the type requires them — omit, never fabricate.
    const file = typeof d.file === "string" && d.file !== "" ? d.file : undefined;
    if (file !== undefined) {
      props.push(`file=${githubEscapeProperty(file)}`);
      if (Number.isInteger(d.line) && d.line >= 1) props.push(`line=${d.line}`);
    }
    props.push(`title=${githubEscapeProperty(githubTitle(d.rule, d.reference ?? ""))}`);
    lines.push(`::${command} ${props.join(",")}::${githubEscapeData(d.message)}`);
  }
  const hiddenTotal = hidden.error + hidden.warn;
  if (hiddenTotal > 0) {
    const parts = [
      ...(hidden.error ? [`${hidden.error} error`] : []),
      ...(hidden.warn ? [`${hidden.warn} warning`] : []),
    ];
    lines.push(`::notice title=drift-linter::${githubEscapeData(
      `drift-linter: ${parts.join(" and ")} annotation(s) not shown — ` +
      `showing the first ${limit} per severity (GitHub displays at most ` +
      `${GITHUB_ANNOTATION_LIMIT_PER_SEVERITY} error and ` +
      `${GITHUB_ANNOTATION_LIMIT_PER_SEVERITY} warning annotations per step); ` +
      `run with --json or --sarif for the full list ` +
      `(${result.diagnostics.length} problem(s) total)`)}`);
  }
  return lines.join("\n");
}

/** One issue in a GitLab Code Quality report (the subset GitLab processes). */
export interface GitlabCodeQualityIssue {
  description: string;
  check_name: string;
  fingerprint: string;
  severity: "info" | "minor" | "major" | "critical" | "blocker";
  location: { path: string; lines: { begin: number } };
}

/**
 * Replace lone surrogates (which JSON.stringify would emit as `\ud800`
 * escapes some parsers reject) and NUL with U+FFFD. Other control
 * characters are left for JSON escaping to handle.
 */
function jsonSafeText(value: string): string {
  let out = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    out += cp === 0 || (cp >= 0xd800 && cp <= 0xdfff) ? "\uFFFD" : ch;
  }
  return out;
}

/**
 * GitLab Code Quality report (`--codequality`): a JSON array in the
 * Code Climate subset GitLab ingests via
 * `artifacts: reports: codequality`, so drift shows in the merge
 * request widget and the Code Quality report — the GitLab counterpart
 * to `--github` annotations / SARIF code scanning. This is distinct
 * from `--junit`, which GitLab renders as a *test* report: Code
 * Quality findings are tracked per fingerprint across pipelines
 * (new vs pre-existing in the MR), test cases are not.
 *
 * Mapping, deliberately conservative: `error` -> `major`, `warn` ->
 * `minor` (never `critical`/`blocker` — a dead path in a rules file
 * must not outrank a security finding in the same widget), and
 * `--fail-on` never changes the level, exactly as with `--github`;
 * the exit code alone decides whether the job goes red. A clean run
 * is an empty array, which is what GitLab expects for "no findings"
 * (no placeholder issue). `check_name` is namespaced
 * (`drift-linter/<rule>`) so it cannot collide with another tool's
 * check in a combined report.
 *
 * The fingerprint is an MD5 of file + rule + reference + occurrence
 * count among identical diagnostics — the baseline/JUnit identity,
 * with no line number and no message wording, so moving a paragraph
 * or rewording a diagnostic does not make GitLab report a known
 * problem as new, while a second copy of the same problem still gets
 * its own fingerprint. Only the fields GitLab processes are emitted
 * (it ignores the rest of the Code Climate spec), so the rename
 * suggestion — which has no field of its own — is folded into
 * `description`. `location.path` is the diagnostic's repo-relative
 * path as-is (leading `./` stripped, separators normalised to `/`):
 * run from the repository root, or GitLab cannot match the path to a
 * file in the MR diff. The CLI prints this with no BOM, which the
 * GitLab parser requires.
 */
export function formatGitlabCodeQuality(result: LintResult): GitlabCodeQualityIssue[] {
  const seen = new Map<string, number>();
  return result.diagnostics.map((d) => {
    const key = `${d.file}\0${d.rule}\0${d.reference}`;
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    const suggestion = d.suggestion
      ? d.fix
        ? ` Renamed to "${d.suggestion}" — run drift-linter --fix to rewrite the reference.`
        : ` Suggestion: "${d.suggestion}" (${d.suggestionSource ?? "moved-file"}; not auto-fixable).`
      : "";
    // Cap the message (untrusted rule-file text) by code point, but
    // always keep the suggestion: it is the actionable part.
    const messageChars = Array.from(jsonSafeText(d.message));
    const message = messageChars.length <= 800
      ? d.message
      : `${messageChars.slice(0, 800).join("")}… [truncated]`;
    return {
      description: jsonSafeText(message) + jsonSafeText(suggestion),
      check_name: `drift-linter/${d.rule}`,
      fingerprint: createHash("md5")
        .update(`drift-linter/codequality/v1\0${key}\0${occurrence}`)
        .digest("hex"),
      severity: d.severity === "error" ? "major" as const : "minor" as const,
      location: {
        path: jsonSafeText(d.file.replace(/\\/g, "/").replace(/^\.\//, "")),
        lines: { begin: Number.isInteger(d.line) && d.line >= 1 ? d.line : 1 },
      },
    };
  });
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
  try { raw = parseJsonText(text); }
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
  "GNUmakefile", "makefile", "Makefile",
]);

const normRel = (p: string): string =>
  p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");

/** Resolve `ref` against the rule file's directory, repo-relative. */
function refCandidates(file: string, reference: string): string[] {
  // Symbol references (`src/index.ts#foo`) touch when the file changed:
  // removing/renaming an export is exactly the drift they report.
  const ref = normRel(reference.split("#")[0]);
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

// ---------------------------------------------------------------- init
//
// Adoption scaffold: `drift-linter init` writes a minimal config and a
// GitHub Actions workflow so a repo goes from "tried it once" to "CI
// checks rule files on every PR" in one command. Plan generation is
// pure here; the CLI owns the filesystem (conflict checks, --force /
// --dry-run, writing).
//
// The generated config carries no comments: JSON has none, and
// validateConfig rejects unknown keys (a typo must fail loudly), so a
// `_comment` field would make the scaffold invalid. It holds only the
// two most-tweaked keys at their empty defaults to show the shape —
// scalar defaults (budgets, severities) are deliberately not copied
// in, so a future default change is not frozen into scaffolded repos.
// The CLI output explains the full key list and links the README.
//
// The workflow pins the Action to @main, not the latest release tag:
// the `format` / `since` inputs are ahead of v1.0.0 (which accepts
// only `path` / `fail-on`), and inline PR annotations are the point of
// the scaffold. The generated file says so and shows the pin-to-tag
// alternative, mirroring the README's CI guidance.

export interface InitFile {
  /** Repo-relative path with POSIX separators, e.g. `.github/workflows/drift-linter.yml`. */
  path: string;
  content: string;
}

const INIT_CONFIG = JSON.stringify({ exclude: [], severity: {} }, null, 2) + "\n";

const INIT_WORKFLOW = `# Generated by \`drift-linter init\`. Lints AI agent rule files
# (AGENTS.md, CLAUDE.md, GEMINI.md, Cursor rules, ...) against the
# real repo on every push and pull request, so dead paths and missing
# scripts fail CI instead of misleading your coding agents.
# Docs: https://github.com/guanyy07/drift-linter
name: drift-linter
on:
  push:
  pull_request:
jobs:
  drift-linter:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # Pinned to @main for now: the \`format\` and \`since\` inputs are
      # ahead of the latest release tag. If you prefer a reproducible
      # pin over inline annotations, use a release tag instead (e.g.
      # @v1.0.0, which accepts only the \`path\` and \`fail-on\` inputs)
      # and drop \`format\` below.
      - uses: guanyy07/drift-linter@main
        with:
          # Inline ::error/::warning annotations on the PR diff.
          format: github
          # Errors fail the job, warnings don't. Set to \`warn\` to
          # fail on warnings too.
          fail-on: error
          # PR mode: report only drift this change could have caused.
          # Needs full history — add \`fetch-depth: 0\` under
          # actions/checkout above, then uncomment:
          # since: \${{ github.event.pull_request.base.sha }}
`;

/**
 * The files `drift-linter init` scaffolds, in write order:
 * `.drift-linter.json`, then `.github/workflows/drift-linter.yml`.
 * Deterministic; the generated config is accepted by validateConfig.
 */
export function buildInitFiles(): InitFile[] {
  return [
    { path: ".drift-linter.json", content: INIT_CONFIG },
    { path: ".github/workflows/drift-linter.yml", content: INIT_WORKFLOW },
  ];
}
