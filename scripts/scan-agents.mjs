// Scan popular GitHub repositories' agent rule files with drift-linter.
//
// Method (skeleton scan, no code executed): take the top-N repositories by
// stars, fetch each recursive git tree via the GitHub API, and for repos
// that carry AGENTS.md, materialise a skeleton in a temp dir — every tree
// path as an empty file, plus the real contents of rule files and
// package.json files — then run lintRepo on it. Path/script existence is
// therefore checked against the real tree at the scanned commit; file
// contents other than rules/manifests are never fetched.
//
// Usage: npm run build && node scripts/scan-agents.mjs [--limit 100] [--out scan.json]
// Requires the `gh` CLI, authenticated (read-only API use).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { estimateTokens, extractReferences, lintRepo } from "../dist/src/index.js";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const LIMIT = Number(opt("--limit", "100"));
const OUT = opt("--out", null);
const MAX_TREE = 150_000;
const RULE_BASENAMES = new Set([
  "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md",
  "GEMINI.md", "CONVENTIONS.md", ".cursorrules", ".windsurfrules", ".clinerules",
]);

const execFileAsync = promisify(execFile);
async function gh(path, raw = false) {
  const argv = ["api", path];
  if (raw) argv.push("-H", "Accept: application/vnd.github.raw+json");
  const { stdout } = await execFileAsync("gh", argv,
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}
const ghJson = async (path) => JSON.parse(await gh(path));

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i).catch((e) => ({ repo: items[i].full_name ?? null, error: String(e.message ?? e).slice(0, 200) }));
    }
  }));
  return out;
}

async function scanRepo(repo) {
  const tree = await ghJson(
    `repos/${repo.full_name}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`);
  const entries = tree.tree.filter((e) => e.type === "blob");
  const agents = entries.filter((e) =>
    e.path.endsWith("/AGENTS.md") || e.path === "AGENTS.md" ||
    e.path.endsWith("/AGENTS.override.md") || e.path === "AGENTS.override.md");
  const base = {
    repo: repo.full_name, stars: repo.stargazers_count,
    treeFiles: entries.length, treeTruncated: Boolean(tree.truncated),
    agentsFiles: agents.length,
  };
  if (!agents.length) return base;
  if (entries.length > MAX_TREE) return { ...base, skipped: `tree > ${MAX_TREE} files` };

  // Chain budget from tree sizes alone (effective file per directory).
  const byDir = new Map();
  for (const a of agents) {
    const dir = a.path.includes("/") ? a.path.slice(0, a.path.lastIndexOf("/")) : "";
    const cur = byDir.get(dir);
    if (!cur || a.path.endsWith("AGENTS.override.md")) byDir.set(dir, a);
  }
  let maxChainBytes = 0;
  for (const [dir, file] of byDir) {
    const segs = dir === "" ? [] : dir.split("/");
    let total = file.size ?? 0;
    for (let i = 0; i < segs.length; i++)
      total += byDir.get(segs.slice(0, i).join("/"))?.size ?? 0;
    maxChainBytes = Math.max(maxChainBytes, total);
  }
  const shadowed = agents.filter((a) => a.path.endsWith("/AGENTS.md") || a.path === "AGENTS.md")
    .filter((a) => agents.some((b) => b.path === a.path.replace(/AGENTS\.md$/, "AGENTS.override.md"))).length;

  // Materialise a *sparse* skeleton and lint it. Writing every tree path
  // as an empty file collapses tmpfs on big repos (tens of thousands of
  // inodes), and lint only needs: rule/manifest contents, plus existence
  // of paths the rules actually reference. So fetch contents first,
  // extract references, and create empty files only for tree paths that
  // could satisfy a reference (exact, suffix, or extension variant).
  const wanted = entries.filter((e) => {
    const name = e.path.split("/").pop();
    return RULE_BASENAMES.has(name) || name === "package.json" ||
      name === "copilot-instructions.md" ||
      e.path.endsWith(".instructions.md") ||
      /\/(\.cursor|\.windsurf|\.continue|\.claude)\/rules\//.test(`/${e.path}`);
  }).sort((a, b) => a.path.split("/").length - b.path.split("/").length).slice(0, 160);
  const contents = new Map();
  let rootAgentsTokens = null;
  await pool(wanted, 8, async (e) => {
    try {
      const content = await gh(
        `repos/${repo.full_name}/contents/${e.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(repo.default_branch)}`,
        true);
      contents.set(e.path, content);
      if (e.path === "AGENTS.md") rootAgentsTokens = estimateTokens(content);
    } catch { /* unreadable/blob-too-large: treated as empty */ }
  });
  const refValues = new Set();
  for (const [path, content] of contents) {
    if (path.endsWith("package.json")) continue;
    for (const ref of extractReferences(content)) {
      if (ref.kind === "script") continue;
      const clean = ref.value.replace(/\/$/, "").replace(/^(\.\/|\.\.\/)+/, "");
      refValues.add(clean);
      for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md"])
        refValues.add(clean + ext), refValues.add(`${clean}/index${ext}`);
      if (/\.(js|mjs|cjs)$/.test(clean))
        for (const ext of [".ts", ".tsx", ".mts"]) refValues.add(clean.replace(/\.(js|mjs|cjs)$/, ext));
    }
  }
  const satisfiesRef = (path) => {
    for (const v of refValues)
      if (path === v || path.endsWith(`/${v}`)) return true;
    return false;
  };
  const tmpBase = process.env.DRIFT_SCAN_TMP ?? tmpdir();
  mkdirSync(tmpBase, { recursive: true });
  const root = mkdtempSync(join(tmpBase, "drift-scan-"));
  let skeletonWriteFailures = 0;
  try {
    const write = (rel, content) => {
      const p = resolve(root, rel);
      if (!p.startsWith(root + sep)) return;
      try {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content);
      } catch { skeletonWriteFailures++; }
    };
    for (const e of entries)
      if (contents.has(e.path)) write(e.path, contents.get(e.path));
      else if (satisfiesRef(e.path)) write(e.path, "");
    // Referenced directories exist as directories even if no file under
    // them satisfied a reference.
    const treeDirs = new Set();
    for (const e of entries) {
      const segs = e.path.split("/");
      for (let i = 1; i < segs.length; i++) treeDirs.add(segs.slice(0, i).join("/"));
    }
    for (const d of treeDirs)
      if (satisfiesRef(d)) {
        try { mkdirSync(resolve(root, d), { recursive: true }); }
        catch { skeletonWriteFailures++; }
      }
    const result = lintRepo(root);
    const byRule = {};
    for (const d of result.diagnostics) byRule[d.rule] = (byRule[d.rule] ?? 0) + 1;
    return {
      ...base,
      nestedAgents: agents.filter((a) => a.path.includes("/")).length,
      rootAgentsBytes: agents.find((a) => a.path === "AGENTS.md")?.size ?? null,
      maxAgentsBytes: Math.max(...agents.map((a) => a.size ?? 0)),
      maxChainBytes, shadowed, rootAgentsTokens,
      filesChecked: result.filesChecked, skeletonWriteFailures,
      diagnostics: result.diagnostics.length,
      errors: result.diagnostics.filter((d) => d.severity === "error").length,
      byRule,
      examples: result.diagnostics.slice(0, 5)
        .map((d) => ({ file: d.file, line: d.line, rule: d.rule, severity: d.severity, reference: d.reference })),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const ONLY = opt("--repo", null);
const repos = ONLY
  ? [await ghJson(`repos/${ONLY}`)]
  : (await ghJson(
      `search/repositories?q=stars:%3E1&sort=stars&order=desc&per_page=${Math.min(LIMIT, 100)}`))
      .items.slice(0, LIMIT);
console.error(`scanning top ${repos.length} repos by stars…`);
const results = await pool(repos, 4, async (repo) => {
  const r = await scanRepo(repo);
  console.error(`  ${repo.full_name}: ${r.agentsFiles ?? "?"} AGENTS.md, ${r.diagnostics ?? "-"} diagnostics${r.error ? ` ERROR ${r.error}` : ""}`);
  return r;
});

const withAgents = results.filter((r) => r.agentsFiles > 0 && !r.error);
const linted = withAgents.filter((r) => r.diagnostics !== undefined);
const pct = (n, d) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const quantile = (xs, q) => (xs.length ? sorted(xs)[Math.min(xs.length - 1, Math.floor(q * xs.length))] : null);
const byRuleTotal = {};
for (const r of linted) for (const [k, v] of Object.entries(r.byRule)) byRuleTotal[k] = (byRuleTotal[k] ?? 0) + v;

const summary = {
  scannedAt: new Date().toISOString(),
  sample: ONLY ? `single repository ${ONLY}` : `top ${repos.length} GitHub repositories by stars`,
  reposScanned: results.length,
  scanErrors: results.filter((r) => r.error).length,
  skeletonWriteFailures: results.reduce((n, r) => n + (r.skeletonWriteFailures ?? 0), 0),
  withAgentsMd: withAgents.length,
  withAgentsMdPct: pct(withAgents.length, results.length),
  linted: linted.length,
  skipped: withAgents.filter((r) => r.skipped).map((r) => r.repo),
  agentsFilesTotal: withAgents.reduce((n, r) => n + r.agentsFiles, 0),
  reposWithNestedAgents: withAgents.filter((r) => r.nestedAgents > 0).length,
  shadowedFiles: withAgents.reduce((n, r) => n + (r.shadowed ?? 0), 0),
  rootAgentsBytesMedian: quantile(linted.map((r) => r.rootAgentsBytes).filter((x) => x !== null), 0.5),
  rootAgentsBytesP90: quantile(linted.map((r) => r.rootAgentsBytes).filter((x) => x !== null), 0.9),
  reposChainOver32KiB: withAgents.filter((r) => r.maxChainBytes > 32768).length,
  reposSingleFileOver32KiB: withAgents.filter((r) => r.maxAgentsBytes > 32768).length,
  reposRootOver4000Tokens: linted.filter((r) => (r.rootAgentsTokens ?? 0) > 4000).length,
  reposWithDiagnostics: linted.filter((r) => r.diagnostics > 0).length,
  reposWithErrors: linted.filter((r) => r.errors > 0).length,
  diagnosticsTotal: linted.reduce((n, r) => n + r.diagnostics, 0),
  errorsTotal: linted.reduce((n, r) => n + r.errors, 0),
  byRuleTotal,
};
const payload = { summary, repos: results };
if (OUT) writeFileSync(OUT, JSON.stringify(payload, null, 2));
console.log(JSON.stringify(summary, null, 2));
