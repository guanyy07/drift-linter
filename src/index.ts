import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export type Severity = "error" | "warn";
export type RuleId = "dead-link" | "missing-path" | "missing-script";
export interface Diagnostic {
  file: string; line: number; rule: RuleId; severity: Severity;
  message: string; reference: string;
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
}
export interface LintOptions {
  /** Inline config; overrides the config file when given. */
  config?: DriftConfig;
  /** Explicit config file path. Default: `<root>/.drift-linter.json` when present. */
  configPath?: string;
}

export class ConfigError extends Error {}

/** Rule-file basenames recognised anywhere in the tree. Names verified against vendor docs (2026-12). */
export const RULE_BASENAMES = new Set([
  "AGENTS.md",          // cross-tool standard (Codex, Cursor, Copilot, ...)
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

// ---------------------------------------------------------------- config

const CONFIG_KEYS = new Set(["ignorePaths", "ignoreReferences", "ignoreScripts", "exclude", "ruleFiles", "severity"]);
const RULE_IDS = new Set<string>(["dead-link", "missing-path", "missing-script"]);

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

/** Glob-lite: exact match, `dir/` prefix, `*` within a segment, `**` across segments. Nothing else is special. */
export function matchPattern(pattern: string, value: string): boolean {
  const p = pattern.replace(/^\.\//, "");
  const v = value.replace(/^\.\//, "");
  if (p.endsWith("/") && !p.includes("*")) return v === p.slice(0, -1) || v.startsWith(p);
  if (!p.includes("*")) return v === p;
  const re = new RegExp("^" + p.split("**").map((part) =>
    part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"),
  ).join(".*") + "$");
  return re.test(v);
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
  return out.sort();
}

// ---------------------------------------------------------------- extraction

/** Blank out YAML frontmatter (Cursor/Copilot globs are not real paths), keeping line numbers. */
export function stripFrontmatter(content: string): string {
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return content;
  const head = content.slice(0, end + 4);
  return head.replace(/[^\n]/g, " ") + content.slice(end + 4);
}

const PATH_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdc|yml|yaml|toml|py|go|rs|sh|bash|zsh|css|scss|html|txt|lock|cfg|ini|env|sql|proto|graphql|vue|svelte)$/i;

/**
 * Normalise a candidate token to a repo-relative path worth checking,
 * or return null when it is not a repo path reference (URL, anchor,
 * absolute/home/env-var path, placeholder, glob, generated output, ...).
 */
export function normalizePathRef(raw: string): string | null {
  let v = raw.trim().replace(/^<|>$/g, "").replace(/[),.;]+$/, "");
  if (!v || v.length > 200) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(v)) return null;      // any URI scheme: https:, mailto:, file:, vscode:
  if (v.startsWith("//") || v.startsWith("#")) return null;  // protocol-relative URL, anchor
  if (v.startsWith("/") || v.startsWith("~") || v.startsWith("$") || v.startsWith("%")) return null; // absolute, home, env
  if (/^[a-zA-Z]:[\\/]/.test(v) || v.startsWith("\\\\")) return null; // Windows / UNC absolute
  if (/[<>{}*$?\\^|&"'`=]/.test(v) || v.includes("...") || v.includes(" ")) return null; // placeholder/glob/regex/shell
  if (v.startsWith("@")) return null;                        // scoped package ( @imports handled separately )
  v = v.split("#")[0].split("?")[0];                         // fragment / query
  v = v.replace(/:\d+(?::\d+)?$/, "");                       // :line[:col] suffix
  if (!v || v.includes(":")) return null;                    // host:port and friends
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(v)) return null;      // date
  if (v.startsWith("path/to/") || v === "path/to") return null; // doc placeholder
  const first = v.replace(/^\.\//, "").split("/")[0];
  if (GENERATED_SEGMENTS.has(first)) return null;            // build output, absent in clean CI
  if (/^\.env(\..+)?$/.test(basename(v))) return null;       // secrets file, legitimately absent
  if (/(^|\.)local\./.test(basename(v))) return null;        // machine-local copy target (config/local.json style)
  if (!v.includes("/")) return PATH_EXT.test(v) ? v : null;  // bare filename needs a known extension
  const segs = v.split("/").filter((s) => s && s !== "." && s !== "..");
  if (segs.length && segs.every((s) => /^[A-Z][A-Z0-9]*$/.test(s))) return null; // CI/CD and other acronyms
  return v;
}

export type ScriptScope =
  | { type: "default" }                       // nearest package.json upward + repo root
  | { type: "dir"; dir: string }              // cd <dir> && ..., --prefix/--dir
  | { type: "package"; target: string }       // pnpm --filter / yarn workspace / npm -w
  | { type: "fanout" };                       // pnpm -r / npm --workspaces / yarn workspaces run

export interface Reference {
  kind: "link" | "path" | "script";
  value: string;
  line: number;
  scope?: ScriptScope;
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
const SCRIPT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9:_./-]*$/;

/** Parse one shell-ish command segment; returns a script reference or null. */
function parseCommand(segment: string, line: number, cdDir: string | null, allowRunless: boolean): Reference | null {
  const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^['"`(]+|['"`,;)]+$/g, "")).filter(Boolean);
  let i = 0;
  while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) || tokens[i] === "cross-env" || tokens[i] === "env")) i++;
  const mgr = tokens[i];
  if (!mgr || !MANAGERS.has(mgr)) return null;
  let scope: ScriptScope = cdDir ? { type: "dir", dir: cdDir } : { type: "default" };
  const args = tokens.slice(i + 1);
  let j = 0;
  const nextValue = (): string | undefined => args[++j];
  while (j < args.length) {
    const a = args[j];
    if (a === "--filter" || a === "-F" || a === "-w" || a === "--workspace") {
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
  if (!sub) return null;
  const rest = args.slice(j + 1).filter((a) => !a.startsWith("-"));
  const fanoutTail = args.slice(j + 1).includes("--workspaces");
  const mk = (name: string | undefined): Reference | null =>
    name && SCRIPT_NAME.test(name) && !BUILTINS[mgr].has(name)
      ? { kind: "script", value: name, line, scope: fanoutTail ? { type: "fanout" } : scope }
      : null;
  if (sub === "run" || sub === "run-script") return mk(rest[0]);
  if (mgr === "yarn" && sub === "workspace") {
    const [target, maybeRun, script] = [args[j + 1], args[j + 2], args[j + 3]];
    if (!target) return null;
    scope = { type: "package", target };
    return mk(maybeRun === "run" ? script : maybeRun);
  }
  if (mgr === "yarn" && sub === "workspaces") {
    scope = { type: "fanout" };
    return mk(args[j + 1] === "run" ? args[j + 2] : args[j + 1]);
  }
  if (!allowRunless) return null; // prose: "yarn is great" is not a script reference
  if (BUILTINS[mgr].has(sub)) return null;
  if ((mgr === "npm" || mgr === "bun") && !RUNLESS_LIFECYCLE.has(sub)) return null;
  return mk(sub);
}

/** Extract script references from a line of shell-ish text (code span or fenced block). */
function extractScripts(text: string, line: number, allowRunless: boolean, out: Reference[]): void {
  let cdDir: string | null = null;
  for (const part of text.split(/(\s*&&\s*|\s*;\s*|\s*\|\|\s*|\s*\|\s*)/)) {
    if (/^\s*;\s*$/.test(part)) { cdDir = null; continue; }
    if (/^\s*(&&|\|\||\|)\s*$/.test(part)) continue;
    const seg = part.trim();
    const cd = seg.match(/^cd\s+(\S+)$/);
    if (cd) { cdDir = cd[1].replace(/^['"]|['"]$/g, ""); continue; }
    const ref = parseCommand(seg, line, cdDir, allowRunless);
    if (ref) out.push(ref);
  }
}

export function extractReferences(content: string): Reference[] {
  const refs: Reference[] = [];
  const lines = stripFrontmatter(content).split("\n");
  let fence: string | null = null;
  let ignoreNext = false;
  lines.forEach((raw, i) => {
    const line = i + 1;
    const fenceMatch = raw.match(/^\s*```(\w*)/);
    if (fenceMatch) { fence = fence === null ? fenceMatch[1] : null; return; }
    if (raw.includes("drift-ignore-next-line")) { ignoreNext = true; return; }
    if (ignoreNext) { ignoreNext = false; return; }
    if (raw.includes("drift-ignore")) return;
    if (fence === "diff" && /^\s*-/.test(raw)) return; // removed lines describe the past
    const text = raw.replace(/~~[^~]*~~/g, " ");       // strikethrough = explicitly deprecated
    if (fence !== null) {
      extractScripts(text, line, true, refs);
      return;
    }
    // Markdown links (not images: badges/assets are not contract references).
    for (const m of text.matchAll(/(?<!!)\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\s*\)/g)) {
      const v = normalizePathRef(m[1]);
      if (v) refs.push({ kind: "link", value: v, line });
    }
    // @imports (Claude Code / Gemini CLI): @docs/foo.md, @./local.md
    for (const m of text.matchAll(/(?:^|\s)@(\.?\.?\/[^\s`]+|[A-Za-z0-9._-]+\/[^\s`]*\.[A-Za-z0-9]+)/g)) {
      const v = normalizePathRef(m[1]);
      if (v) refs.push({ kind: "path", value: v, line });
    }
    // Code spans: scripts or paths. Blank them out before scanning prose.
    const prose = text.replace(/`([^`\n]+)`/g, (_whole, inner: string) => {
      const v = inner.trim();
      const before = refs.length;
      extractScripts(v, line, true, refs);
      if (refs.length === before) {
        const p = normalizePathRef(v);
        if (p) refs.push({ kind: "path", value: p, line });
      }
      return " ";
    });
    // Prose: only explicit `run` / targeted forms count as script references.
    extractScripts(prose, line, false, refs);
  });
  // De-duplicate identical references on the same line.
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = `${r.kind}:${r.value}:${r.line}:${JSON.stringify(r.scope ?? null)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------- packages

interface Pkg { dir: string; name?: string; scripts: Set<string>; }

function readPkg(dir: string): Pkg | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as
      { name?: string; scripts?: Record<string, string> };
    return { dir, name: pkg.name, scripts: new Set(Object.keys(pkg.scripts ?? {})) };
  } catch { return null; }
}

/** All package.json files under root (monorepo members), depth-capped. */
function collectPackages(root: string): Pkg[] {
  const out: Pkg[] = [];
  const walk = (dir: string, depth: number): void => {
    const pkg = readPkg(dir);
    if (pkg) out.push(pkg);
    if (depth >= 6) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      if (SKIP_DIRS.has(e)) continue;
      const p = join(dir, e);
      try { if (statSync(p).isDirectory()) walk(p, depth + 1); } catch { /* ignore */ }
    }
  };
  walk(root, 0);
  return out;
}

/** Nearest package.json at or above `dir`, not escaping `root`. */
function nearestPkg(root: string, dir: string): Pkg | null {
  let cur = resolve(dir);
  for (;;) {
    const pkg = readPkg(cur);
    if (pkg) return pkg;
    if (cur === root) return null;
    const parent = dirname(cur);
    if (parent === cur || !cur.startsWith(root)) return null;
    cur = parent;
  }
}

// ---------------------------------------------------------------- lint

const DEFAULT_SEVERITY: Record<RuleId, Severity> = {
  "dead-link": "error", "missing-script": "error", "missing-path": "warn",
};

export function lintRepo(rootInput: string, options: LintOptions = {}): LintResult {
  const root = resolve(rootInput);
  if (!existsSync(root)) throw new ConfigError(`path does not exist: ${root}`);
  const config = loadConfig(root, options);
  const files = findRuleFiles(root, config);
  const packages = collectPackages(root);
  const rootPkg = packages.find((p) => p.dir === root) ?? null;
  const diagnostics: Diagnostic[] = [];

  const severityFor = (rule: RuleId): Severity | "off" =>
    config.severity?.[rule] ?? DEFAULT_SEVERITY[rule];
  const ignoredRef = (value: string): boolean =>
    (config.ignoreReferences ?? []).some((x) => x === value || x === `script:${value}`);

  const scriptExists = (ref: Reference, ruleDir: string): boolean | null => {
    // Returns null when the reference cannot be resolved confidently (never flag).
    const scope = ref.scope ?? { type: "default" as const };
    const has = (pkgs: Array<Pkg | null>): boolean | null => {
      const real = pkgs.filter((p): p is Pkg => p !== null);
      if (!real.length) return null;
      return real.some((p) => p.scripts.has(ref.value));
    };
    switch (scope.type) {
      case "fanout": return has(packages);
      case "package": {
        const target = scope.target;
        const byName = packages.filter((p) => p.name === target);
        if (byName.length) return has(byName);
        if (!target.startsWith("@") && (target.startsWith(".") || existsSync(resolve(root, target)))) {
          // path selector, e.g. pnpm --filter ./packages/web (scoped names contain "/" too)
          const dir = resolve(root, target);
          return has([readPkg(dir) ?? nearestPkg(root, dir)]);
        }
        return null; // unknown workspace selector: do not guess
      }
      case "dir": {
        if (scope.dir.includes("$") || scope.dir.startsWith("~") || scope.dir.startsWith("/")) return null;
        const dir = existsSync(resolve(ruleDir, scope.dir)) ? resolve(ruleDir, scope.dir) : resolve(root, scope.dir);
        return has([readPkg(dir) ?? nearestPkg(root, dir)]); // targeted: no root fallback (would mask drift)
      }
      default:
        return has([nearestPkg(root, ruleDir), rootPkg]);
    }
  };

  for (const file of files) {
    const rel = relative(root, file).split(sep).join("/");
    const content = readFileSync(file, "utf8");
    for (const ref of extractReferences(content)) {
      if (ignoredRef(ref.value)) continue;
      if (ref.kind === "script") {
        if ((config.ignoreScripts ?? []).includes(ref.value)) continue;
        const rule: RuleId = "missing-script";
        const sev = severityFor(rule);
        if (sev === "off") continue;
        if (scriptExists(ref, dirname(file)) === false)
          diagnostics.push({ file: rel, line: ref.line, rule, severity: sev,
            message: `Script "${ref.value}" is not defined in the relevant package.json`, reference: ref.value });
      } else {
        if (matchesAny(config.ignorePaths, ref.value)) continue;
        const rule: RuleId = ref.kind === "link" ? "dead-link" : "missing-path";
        const sev = severityFor(rule);
        if (sev === "off") continue;
        const candidates = [resolve(dirname(file), ref.value), resolve(root, ref.value)];
        if (candidates.some((c) => existsSync(c))) continue;
        // Slash tokens with no extension and no existing anchor directory are
        // prose (input/output, application/json, owner/repo), not paths.
        const clean = ref.value.replace(/^\.\//, "");
        const anchored = ref.value.startsWith("./") || ref.value.startsWith("../") || ref.value.endsWith("/");
        if (!anchored && !PATH_EXT.test(clean)) {
          const first = clean.split("/")[0];
          if (!existsSync(join(dirname(file), first)) && !existsSync(join(root, first))) continue;
        }
        diagnostics.push({ file: rel, line: ref.line, rule, severity: sev,
          message: `Referenced path "${ref.value}" does not exist`, reference: ref.value });
      }
    }
  }
  diagnostics.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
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
  const body = stripFrontmatter(source).trim() + "\n";
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  const header = `<!-- Generated by drift-linter from ${options.sourceName ?? "the source rules file"} (sha256:${hash}). Edit the source, then re-run drift-linter --compile. -->\n\n`;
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
