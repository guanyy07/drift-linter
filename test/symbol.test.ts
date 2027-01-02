import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  applyBaseline, applyChangedOnly, applyFixes, buildBaseline, extractExports,
  extractReferences, formatSarif, formatText, lintRepo, parseBaseline,
  serializeBaseline, type LintResult,
} from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "drift-symbol-"));
  writeFileSync(join(root, "package.json"),
    JSON.stringify({ scripts: { build: "tsc", test: "node --test" } }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
const rules = (refs: string): string => `# Rules\n\n${refs}\n`;

// ---------------------------------------------------------------- syntax

test("extractReferences: path#symbol in code spans, links and @imports", () => {
  const refs = extractReferences(
    "Use `src/index.ts#createAgent`, see [api](src/api.ts#fetchUser) " +
    "and @src/util.ts#debounce.");
  assert.deepEqual(refs, [
    { kind: "path", value: "src/index.ts", line: 1, symbol: "createAgent" },
    { kind: "link", value: "src/api.ts", line: 1, symbol: "fetchUser" },
    { kind: "path", value: "src/util.ts", line: 1, symbol: "debounce" },
  ]);
});

test("extractReferences: anchors and pointers are not symbols (unchanged)", () => {
  // Markdown heading anchors, GitHub line anchors and data-file
  // pointers keep their pre-existing semantics: file checked, fragment
  // stripped, no symbol recorded.
  const refs = extractReferences(
    "`docs/guide.md#setup` `src/index.ts#L10` `src/index.ts#L10-L20` " +
    "`package.json#scripts` `styles.css#header`");
  assert.deepEqual(refs, [
    { kind: "path", value: "docs/guide.md", line: 1 },
    { kind: "path", value: "src/index.ts", line: 1 },
    { kind: "path", value: "package.json", line: 1 },
    { kind: "path", value: "styles.css", line: 1 },
  ]);
});

test("no symbol references: diagnostics and text output are byte-identical", () => {
  const root = fixture({
    "AGENTS.md": rules("Run `npm run deploy`, see `src/removed.ts` and [old](docs/gone.md)."),
    "src/index.ts": "export const createAgent = () => {};",
  });
  const result = lintRepo(root);
  assert.equal(formatText(result), [
    'AGENTS.md:3  error  dead-link  Referenced path "docs/gone.md" does not exist',
    'AGENTS.md:3  warn  missing-path  Referenced path "src/removed.ts" does not exist',
    'AGENTS.md:3  error  missing-script  Script "deploy" is not defined in the relevant package.json',
    "",
    "3 problem(s) in 1 rule file(s)",
  ].join("\n"));
  assert.ok(result.diagnostics.every((d) => !("symbol" in d)));
});

// ---------------------------------------------------------------- present

test("exports that exist pass: declarations, lists, aliases, re-exports, CJS", () => {
  const root = fixture({
    "AGENTS.md": rules([
      "`src/decl.ts#createAgent` `src/decl.ts#Agent` `src/decl.ts#AgentOptions`",
      "`src/decl.ts#Mode` `src/decl.ts#helper` `src/decl.ts#default`",
      "`src/list.ts#renamed` `src/list.ts#fromOther` `src/list.ts#types`",
      "`src/star.ts#deep` `src/cjs.cjs#legacy` `src/cjs.cjs#alsoLegacy`",
      "`src/destructure.ts#picked` `src/destructure.ts#second`",
    ].join("\n")),
    "src/decl.ts": [
      "export const createAgent = () => {};",
      "export class Agent {}",
      "export interface AgentOptions { name: string }",
      "export enum Mode { Fast, Slow }",
      "export async function* helper() {}",
      "export default createAgent;",
    ].join("\n"),
    "src/list.ts": [
      "const internal = 1;",
      "export { internal as renamed };",
      'export { fromOther } from "./other.js";',
      'export * as types from "./types.js";',
    ].join("\n"),
    "src/other.ts": "export const fromOther = 1;",
    "src/types.ts": "export type T = string;",
    "src/star.ts": 'export * from "./impl.js";',
    "src/impl.ts": "export const deep = 1;",
    "src/cjs.cjs": "module.exports = { legacy: 1 };\nexports.alsoLegacy = 2;",
    "src/destructure.ts":
      "export const { picked, other: second } = { picked: 1, other: 2 };",
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

test("export type * re-exports resolve like plain export * (no false missing-symbol)", () => {
  // `export type * from` / `export type * as ns from` (TS >= 5.0) used
  // to parse as a nameless `type` declaration: empty, decidable export
  // set, so every symbol behind the barrel was flagged missing.
  const root = fixture({
    "AGENTS.md": rules(
      "`src/barrel.ts#T` `src/barrel.ts#types` `src/barrel.ts#Nope`"),
    "src/barrel.ts": [
      'export type * from "./types.js";',
      'export type * as types from "./types.js";',
    ].join("\n"),
    "src/types.ts": "export type T = string;",
  });
  const diags = lintRepo(root).diagnostics;
  // T and types pass; Nope is still decidable through the followed
  // star re-export, so exactly that one is flagged.
  assert.equal(diags.length, 1);
  assert.equal(diags[0].rule, "missing-symbol");
  assert.equal(diags[0].symbol, "Nope");
  // Same modifier, no space before the brace: `export type{Foo}`.
  assert.ok(extractExports('export type{Foo} from "./x.js";').names.has("Foo"));
});

test("extensionless, directory-index and compiled-name symbol refs resolve", () => {
  const root = fixture({
    "AGENTS.md": rules(
      "`src/entry#boot` `src/feature#Widget` `src/compiled.js#run` `src/feature/index#Widget`"),
    "src/entry.ts": "export const boot = () => {};",
    "src/feature/index.tsx": "export const Widget = () => null;",
    "src/compiled.ts": "export const run = () => {};",
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

test("code-span symbol ref resolves by suffix somewhere in the repo", () => {
  const root = fixture({
    "AGENTS.md": rules("Entry: `src/index.ts#createAgent`."),
    "packages/agent/src/index.ts": "export const createAgent = () => {};",
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

test("several suffix candidates: symbol in any one of them passes", () => {
  const root = fixture({
    "AGENTS.md": rules("Entry: `src/index.ts#createAgent`."),
    "packages/a/src/index.ts": "export const somethingElse = 1;",
    "packages/b/src/index.ts": "export const createAgent = () => {};",
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

// ---------------------------------------------------------------- missing

test("missing symbol is an error naming file, symbol and closest export", () => {
  const root = fixture({
    "AGENTS.md": rules("Entry: `src/index.ts#createAgents`."),
    "src/index.ts": "export const createAgent = () => {};\nexport const version = 1;",
  });
  const [d] = lintRepo(root).diagnostics;
  assert.equal(d.rule, "missing-symbol");
  assert.equal(d.severity, "error");
  assert.equal(d.reference, "src/index.ts#createAgents");
  assert.equal(d.symbol, "createAgents");
  assert.equal(d.message,
    'Symbol "createAgents" is not exported by "src/index.ts" — did you mean "createAgent"?');
  assert.ok(!("fix" in d));
});

test("missing symbol with no close export gets no suggestion; ties get none", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/index.ts#zzqq` and `src/index.ts#getUsr`."),
    "src/index.ts": "export const getUser = 1;\nexport const getUse = 2;",
  });
  const diags = lintRepo(root).diagnostics;
  assert.equal(diags.length, 2);
  assert.ok(diags.every((d) => !d.message.includes("did you mean")));
});

test("several suffix candidates, none exports it: flagged once", () => {
  const root = fixture({
    "AGENTS.md": rules("Entry: `src/index.ts#createAgent`."),
    "packages/a/src/index.ts": "export const a = 1;",
    "packages/b/src/index.ts": "export const b = 1;",
  });
  const [d] = lintRepo(root).diagnostics;
  assert.equal(d.rule, "missing-symbol");
  assert.match(d.message, /any of the 2 files matching "src\/index\.ts"/);
});

test("#default: export default and `as default` count, export * does not", () => {
  const root = fixture({
    "AGENTS.md": rules(
      "`src/a.ts#default` `src/b.ts#default` `src/c.ts#default` `src/d.ts#default`"),
    "src/a.ts": "export default function main() {}",
    "src/b.ts": "const widget = 1;\nexport { widget as default };",
    "src/c.ts": 'export * from "./a.js";', // default is never re-exported
    "src/d.ts": "export const named = 1;",
  });
  const diags = lintRepo(root).diagnostics;
  assert.deepEqual(diags.map((d) => d.reference),
    ["src/c.ts#default", "src/d.ts#default"]);
  assert.ok(diags.every((d) => d.rule === "missing-symbol"));
});

test("export * chains are followed, cycles included", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/index.ts#deep` `src/index.ts#looped`"),
    "src/index.ts": 'export * from "./mid.js";\nexport * from "./loop.js";',
    "src/mid.ts": 'export * from "./impl.js";',
    "src/impl.ts": "export const deep = 1;",
    "src/loop.ts": 'export * from "./index.js";\nexport const looped = 1;',
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

test("unverifiable export sets are never flagged", () => {
  const root = fixture({
    "AGENTS.md": rules([
      "`src/pkg.ts#anything`",      // export * from a package
      "`src/broken.ts#anything`",   // export * from a missing file
      "`src/dynamic.cjs#anything`", // module.exports = someValue
      "`src/equals.ts#anything`",   // export = foo
    ].join("\n")),
    "src/pkg.ts": 'export * from "some-package";',
    "src/broken.ts": 'export * from "./does-not-exist.js";',
    "src/dynamic.cjs": "module.exports = buildExports();",
    "src/equals.ts": "const foo = { anything: 1 };\nexport = foo;",
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

test("exports in comments, strings, templates and regexes do not count", () => {
  const root = fixture({
    "AGENTS.md": rules(
      "`src/index.ts#ghost` `src/index.ts#alsoGhost` `src/index.ts#real`"),
    "src/index.ts": [
      "// export const ghost = 1;",
      "/* export const alsoGhost = 1; */",
      'const doc = "export const ghost = 1";',
      "const tpl = `export const alsoGhost = 1 ${doc}`;",
      "const re = /export const ghost/;",
      "export const real = tpl.length + re.source.length;",
    ].join("\n"),
  });
  const diags = lintRepo(root).diagnostics;
  assert.deepEqual(diags.map((d) => d.symbol), ["ghost", "alsoGhost"]);
});

test("JSX apostrophes and division do not hide real exports", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/widget.tsx#Widget` `src/math.ts#ratio`"),
    "src/widget.tsx":
      "export const Widget = () => <p>don't panic</p>;\n",
    "src/math.ts": "const x = 10 / 2 / 5;\nexport const ratio = x;",
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

// ---------------------------------------------------------------- file gone

test("missing file: only the path diagnostic, reference keeps the symbol", () => {
  const root = fixture({
    "AGENTS.md": rules("See `src/gone.ts#foo` and [old](src/also-gone.ts#bar)."),
    "src/index.ts": "export {};",
  });
  const diags = lintRepo(root).diagnostics;
  assert.deepEqual(diags.map((d) => [d.rule, d.reference]), [
    ["dead-link", "src/also-gone.ts#bar"],
    ["missing-path", "src/gone.ts#foo"],
  ]);
  assert.ok(diags.every((d) => d.symbol !== undefined));
});

test("renamed file: suggestion shown, but --fix never rewrites symbol refs", () => {
  const root = fixture({
    "AGENTS.md": rules("Entry: `src/old.ts#createAgent`."),
    "src/new.ts": "export const createAgent = () => {};",
  });
  const result = lintRepo(root, { renames: { "src/old.ts": "src/new.ts" } });
  const [d] = result.diagnostics;
  assert.equal(d.rule, "missing-path");
  assert.equal(d.suggestion, "src/new.ts");
  assert.equal(d.suggestionSource, "git-rename");
  assert.ok(!("fix" in d));
  assert.match(d.message, /never auto-fixed/);
  const outcome = applyFixes(root, result);
  assert.deepEqual(outcome.applied, []);
  assert.match(readFileSync(join(root, "AGENTS.md"), "utf8"), /src\/old\.ts#createAgent/);
});

test("unsupported language symbol refs fail closed; pointers still pass", () => {
  const root = fixture({
    "AGENTS.md": rules(
      "`scripts/tool.py#main` `src/Widget.vue#Widget` " +
      "`package.json#scripts` `docs/guide.md#setup`"),
    "scripts/tool.py": "def main():\n    pass\n",
    "src/Widget.vue": "<template><div /></template>",
    "docs/guide.md": "# Setup\n",
  });
  const diags = lintRepo(root).diagnostics;
  assert.deepEqual(diags.map((d) => [d.rule, d.reference]), [
    ["missing-symbol", "scripts/tool.py#main"],
    ["missing-symbol", "src/Widget.vue#Widget"],
  ]);
  assert.match(diags[0].message, /only JS\/TS files/);
});

test("links stay strict: suffix match elsewhere does not satisfy a link", () => {
  const root = fixture({
    "AGENTS.md": rules("See [entry](src/index.ts#createAgent)."),
    "packages/a/src/index.ts": "export const createAgent = () => {};",
  });
  const diags = lintRepo(root).diagnostics;
  assert.deepEqual(diags.map((d) => d.rule), ["dead-link"]);
});

test("nearest candidate wins for nested rule files", () => {
  const root = fixture({
    "pkg/AGENTS.md": rules("Entry: `src/index.ts#createAgent`."),
    "pkg/src/index.ts": "export const localOnly = 1;",
    "src/index.ts": "export const createAgent = () => {};",
  });
  const diags = lintRepo(root).diagnostics;
  assert.deepEqual(diags.map((d) => [d.rule, d.file]),
    [["missing-symbol", "pkg/AGENTS.md"]]);
  assert.match(diags[0].message, /"pkg\/src\/index\.ts"/);
});

test("generated output and fenced examples are not symbol-checked", () => {
  const root = fixture({
    "AGENTS.md": rules("Build output: `dist/index.js#foo`.\n\n```md\n`src/index.ts#ghost`\n```"),
    "src/index.ts": "export const real = 1;",
  });
  assert.deepEqual(lintRepo(root).diagnostics, []);
});

test("duplicate symbol refs on a line report once; distinct symbols each report", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/index.ts#gone` `src/index.ts#gone` `src/index.ts#alsoGone`"),
    "src/index.ts": "export const real = 1;",
  });
  assert.deepEqual(lintRepo(root).diagnostics.map((d) => d.symbol),
    ["gone", "alsoGone"]);
});

// ---------------------------------------------------------------- config

test("severity config: warn, off, and independence from the path rule", () => {
  const files = {
    "AGENTS.md": rules("`src/index.ts#gone` and `src/missing.ts#gone`."),
    "src/index.ts": "export const real = 1;",
  };
  const warn = lintRepo(fixture(files),
    { config: { severity: { "missing-symbol": "warn" } } });
  assert.equal(warn.diagnostics.find((d) => d.rule === "missing-symbol")?.severity, "warn");

  const off = lintRepo(fixture(files),
    { config: { severity: { "missing-symbol": "off" } } });
  assert.deepEqual(off.diagnostics.map((d) => d.rule), ["missing-path"]);

  const pathOff = lintRepo(fixture(files),
    { config: { severity: { "missing-path": "off" } } });
  assert.deepEqual(pathOff.diagnostics.map((d) => d.rule), ["missing-symbol"]);
});

test("ignoreReferences, ignorePaths and drift-ignore suppress symbol refs", () => {
  const files = {
    "AGENTS.md": rules(
      "`src/index.ts#gone` `src/other.ts#gone` `src/third.ts#gone` <!-- drift-ignore -->"),
    "src/index.ts": "export const real = 1;",
    "src/other.ts": "export const real = 1;",
    "src/third.ts": "export const real = 1;",
  };
  const root = fixture(files);
  assert.deepEqual(lintRepo(root, {
    config: {
      ignoreReferences: ["src/index.ts#gone"],
      ignorePaths: ["src/other.ts"],
    },
  }).diagnostics, []);
});

// ---------------------------------------------------------------- interplay

test("baseline: symbol drift is recorded per symbol and suppressed", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/index.ts#gone`"),
    "src/index.ts": "export const real = 1;",
  });
  const baseline = parseBaseline(serializeBaseline(buildBaseline(lintRepo(root))));
  assert.deepEqual(baseline.entries, [{
    file: "AGENTS.md", rule: "missing-symbol",
    reference: "src/index.ts#gone", count: 1,
  }]);
  const outcome = applyBaseline(lintRepo(root), baseline);
  assert.deepEqual(outcome.result.diagnostics, []);
  assert.equal(outcome.suppressed.length, 1);

  // A different missing symbol in the same file is new drift, not debt.
  writeFileSync(join(root, "AGENTS.md"), rules("`src/index.ts#alsoGone`"));
  const fresh = applyBaseline(lintRepo(root), baseline);
  assert.equal(fresh.result.diagnostics.length, 1);
  assert.equal(fresh.stale.length, 1);
});

test("changed-only: editing the target file surfaces its symbol drift", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/index.ts#gone`"),
    "src/index.ts": "export const real = 1;",
  });
  const result: LintResult = lintRepo(root);
  assert.equal(applyChangedOnly(result, ["src/index.ts"]).result.diagnostics.length, 1);
  assert.equal(applyChangedOnly(result, ["AGENTS.md"]).result.diagnostics.length, 1);
  assert.equal(applyChangedOnly(result, ["docs/unrelated.md"]).hidden.length, 1);
});

test("SARIF: missing-symbol rule id, error level, symbol property", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/index.ts#gone`"),
    "src/index.ts": "export const real = 1;",
  });
  const sarif = formatSarif(lintRepo(root), { version: "1.1.0" }) as any;
  const run = sarif.runs[0];
  assert.deepEqual(run.tool.driver.rules.map((r: any) => r.id), ["missing-symbol"]);
  assert.equal(run.results[0].ruleId, "missing-symbol");
  assert.equal(run.results[0].level, "error");
  assert.equal(run.results[0].properties.symbol, "gone");
});

test("CLI: missing symbol exits 1 and names the rule; clean exits 0", () => {
  const root = fixture({
    "AGENTS.md": rules("`src/index.ts#gone`"),
    "src/index.ts": "export const real = 1;",
  });
  const run = (args: string[]): { code: number; out: string } => {
    try {
      return { code: 0, out: execFileSync("node", [CLI, ...args],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      return { code: err.status, out: `${err.stdout}${err.stderr}` };
    }
  };
  const bad = run([root]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /missing-symbol/);
  writeFileSync(join(root, "AGENTS.md"), rules("`src/index.ts#real`"));
  assert.equal(run([root]).code, 0);
});

// ---------------------------------------------------------------- scanner

test("extractExports: shapes that are not exports, dynamic sets, declarators", () => {
  const notExports = extractExports(
    "class A { export() {} }\nconst o = { export: 1 };\na.export = 2;");
  assert.deepEqual([...notExports.names], []);
  assert.equal(notExports.hasDefault, false);

  const dynamic = extractExports("module.exports = build();");
  assert.equal(dynamic.hasDefault, true);
  assert.equal(dynamic.unverifiable, true);

  const declarators = extractExports(
    "export const a: Record<string, number> = {}, b = 2;\n" +
    "export let c, d;\nexport const e = 1\nexport const f = 2");
  assert.deepEqual([...declarators.names].sort(), ["a", "b", "c", "d", "e", "f"]);

  const stringNamed = extractExports(
    'export { "str-name" as strName, foo as "other-name" };');
  assert.deepEqual([...stringNamed.names].sort(), ["other-name", "strName"]);
});
