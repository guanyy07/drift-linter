import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  GITHUB_ANNOTATION_LIMIT_PER_SEVERITY, formatGithubAnnotations, lintRepo,
  type Diagnostic, type LintResult,
} from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "drift-github-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/index.ts"), "export {};");
  writeFileSync(join(root, "package.json"),
    JSON.stringify({ scripts: { build: "tsc", test: "node --test" } }));
  return root;
}
function runCli(args: string[]): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync("node", [CLI, ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}
const diag = (over: Partial<Diagnostic> = {}): Diagnostic => ({
  file: "AGENTS.md", line: 3, rule: "missing-path", severity: "warn",
  message: 'Referenced path "src/gone.ts" does not exist',
  reference: "src/gone.ts", ...over,
});
const result = (diagnostics: Diagnostic[]): LintResult =>
  ({ diagnostics, filesChecked: 1 });

test("github: clean run emits one ::notice, exit 0", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "Entry: `src/index.ts`. Build: `npm run build`.\n");
  assert.equal(formatGithubAnnotations(lintRepo(root)),
    "::notice title=drift-linter::drift-linter: OK (1 rule file(s) checked, no drift)");
  const cli = runCli([root, "--github"]);
  assert.equal(cli.code, 0);
  assert.equal(cli.out.trim(),
    "::notice title=drift-linter::drift-linter: OK (1 rule file(s) checked, no drift)");
});

test("github: errors are ::error, warnings ::warning, with file/line/title", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"),
    "[gone](docs/gone.md)\nSee `src/removed.ts`.\n"); // dead-link error + missing-path warn
  const cli = runCli([root, "--github"]);
  assert.equal(cli.code, 1);
  const lines = cli.out.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0],
    /^::error file=AGENTS\.md,line=1,title=dead-link%3A docs\/gone\.md::/);
  assert.match(lines[1],
    /^::warning file=AGENTS\.md,line=2,title=missing-path%3A src\/removed\.ts::/);
});

test("github: annotation level is the diagnostic severity, exit code follows --fail-on", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "See `src/removed.ts`.\n"); // warn only
  // Default --fail-on error: warning annotation, but the job stays green.
  const relaxed = runCli([root, "--github"]);
  assert.equal(relaxed.code, 0);
  assert.match(relaxed.out, /^::warning /m);
  // --fail-on warn: exit 1, yet the annotation is still ::warning —
  // --fail-on never promotes the level, the exit code does the failing.
  const strict = runCli([root, "--github", "--fail-on", "warn"]);
  assert.equal(strict.code, 1);
  assert.match(strict.out, /^::warning /m);
  assert.doesNotMatch(strict.out, /^::error /m);
});

test("github: crafted path/reference/message cannot forge a workflow command", () => {
  const evil = result([diag({
    severity: "error",
    file: "AGENTS.md\n::error file=evil,line=1::forged\r\nAGENTS2.md",
    reference: "a:b,c%d\ne::warning::forged",
    // Literal %0A must stay literal (%250A), never decode to a newline;
    // a real newline + command must be flattened into this one line.
    message: "100% drift %0A\n::set-output name=x::y\r\n::error::forged",
  })]);
  const out = formatGithubAnnotations(evil);
  const lines = out.split("\n");
  assert.equal(lines.length, 1, "exactly one annotation line");
  assert.ok(!out.includes("\r"), "no raw CR survives");
  // Property values: % \r \n : , all escaped, so the property list
  // cannot be truncated or extended by the crafted file/title.
  assert.match(lines[0], /^::error file=AGENTS\.md%0A%3A%3Aerror file=evil%2Cline=1%3A%3Aforged%0D%0AAGENTS2\.md,line=3,title=missing-path%3A a%3Ab%2Cc%25d%0Ae%3A%3Awarning%3A%3Aforged::/);
  // Message body: % first, then CR/LF; ':' and ',' stay readable.
  assert.ok(lines[0].endsWith(
    "100%25 drift %250A%0A::set-output name=x::y%0D%0A::error::forged"));
});

test("github: missing file/line properties are omitted, never fabricated", () => {
  const noFile = formatGithubAnnotations(result([
    diag({ file: "" }), // empty file: no file=, and no orphan line=
    diag({ file: undefined as unknown as string }),
    diag({ line: 0 }),
    diag({ line: -2 }),
    diag({ line: 1.5 }),
    diag({ line: undefined as unknown as number }),
  ]));
  const lines = noFile.split("\n");
  assert.equal(lines.length, 6);
  assert.match(lines[0], /^::warning title=missing-path%3A src\/gone\.ts::/);
  assert.match(lines[1], /^::warning title=/);
  for (const line of lines.slice(2))
    assert.match(line, /^::warning file=AGENTS\.md,title=/);
  assert.doesNotMatch(noFile, /line=/);
});

test("github: title carries the rule and is length-capped", () => {
  const out = formatGithubAnnotations(result([
    diag({ reference: "x".repeat(500) }),
    diag({ reference: "" }),
  ]));
  const [long, bare] = out.split("\n");
  const title = long.match(/title=([^:]*(?:%3A[^:]*)?)::/)?.[1] ?? "";
  assert.ok(title.startsWith("missing-path%3A xxx"), title.slice(0, 40));
  assert.ok(Array.from(title).length <= 210, `title too long: ${title.length}`);
  assert.match(bare, /title=missing-path::/);
});

test("github: caps at 10 per severity and summarises the rest in a ::notice", () => {
  assert.equal(GITHUB_ANNOTATION_LIMIT_PER_SEVERITY, 10);
  const diags: Diagnostic[] = [];
  for (let i = 1; i <= 12; i++)
    diags.push(diag({ severity: "error", rule: "dead-link", line: i, reference: `e${i}.md` }));
  for (let i = 1; i <= 11; i++)
    diags.push(diag({ line: 100 + i, reference: `w${i}.ts` }));
  const lines = formatGithubAnnotations(result(diags)).split("\n");
  assert.equal(lines.filter((l) => l.startsWith("::error ")).length, 10);
  assert.equal(lines.filter((l) => l.startsWith("::warning ")).length, 10);
  assert.equal(lines.length, 21);
  // First 10 of each severity, in diagnostic order.
  assert.match(lines[0], /title=dead-link%3A e1\.md/);
  assert.match(lines[9], /title=dead-link%3A e10\.md/);
  assert.match(lines[10], /title=missing-path%3A w1\.ts/);
  const summary = lines[20];
  assert.match(summary, /^::notice title=drift-linter::/);
  assert.match(summary, /2 error and 1 warning annotation\(s\) not shown/);
  assert.match(summary, /--json or --sarif/);
  assert.match(summary, /23 problem\(s\) total/);
  // Exactly at the cap: no summary.
  const atCap = formatGithubAnnotations(result(diags.slice(0, 10))).split("\n");
  assert.equal(atCap.length, 10);
  assert.doesNotMatch(atCap.join("\n"), /::notice/);
});

test("github: maxPerSeverity override, zero, and validation", () => {
  const diags = [diag(), diag({ line: 4 }), diag({ line: 5 })];
  const two = formatGithubAnnotations(result(diags), { maxPerSeverity: 2 }).split("\n");
  assert.equal(two.length, 3);
  assert.match(two[2], /1 warning annotation\(s\) not shown/);
  const zero = formatGithubAnnotations(result(diags), { maxPerSeverity: 0 }).split("\n");
  assert.equal(zero.length, 1);
  assert.match(zero[0], /^::notice .*3 warning annotation\(s\) not shown/);
  assert.throws(() => formatGithubAnnotations(result(diags), { maxPerSeverity: -1 }),
    RangeError);
  assert.throws(() => formatGithubAnnotations(result(diags), { maxPerSeverity: 1.5 }),
    RangeError);
});

test("github: mutually exclusive with --json/--sarif/--junit, refused with --fix/--update-baseline", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "Entry: `src/index.ts`.\n");
  for (const other of ["--json", "--sarif", "--junit"]) {
    const cli = runCli([root, "--github", other]);
    assert.equal(cli.code, 2, other);
    assert.match(cli.out, /mutually exclusive/);
  }
  const fix = runCli([root, "--github", "--fix"]);
  assert.equal(fix.code, 2);
  assert.match(fix.out, /--fix cannot combine with .*--github/);
  const update = runCli([root, "--github", "--update-baseline"]);
  assert.equal(update.code, 2);
  assert.match(update.out, /--update-baseline cannot combine with .*--github/);
  assert.ok(!existsSync(join(root, ".drift-baseline.json")),
    "refused --update-baseline writes nothing");
});

test("github: composes with baseline (suppressed drift annotates as clean)", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "[gone](docs/gone.md)\n");
  assert.equal(runCli([root, "--update-baseline"]).code, 0);
  const cli = runCli([root, "--github"]);
  assert.equal(cli.code, 0);
  assert.match(cli.out, /^::notice title=drift-linter::drift-linter: OK/m);
  assert.doesNotMatch(cli.out, /^::error /m);
});

test("github: composes with --changed-only / --since", () => {
  const root = fixture();
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
      { encoding: "utf8" });
  writeFileSync(join(root, "AGENTS.md"), "See `src/removed.ts`.\n"); // pre-existing warn
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  // Nothing changed: the pre-existing warning is hidden, clean notice.
  const hidden = runCli([root, "--github", "--changed-only"]);
  assert.equal(hidden.code, 0);
  assert.match(hidden.out, /^::notice /m);
  // Touch the rule file: the warning surfaces as an annotation.
  writeFileSync(join(root, "AGENTS.md"), "See `src/removed.ts` please.\n");
  const shown = runCli([root, "--github", "--changed-only"]);
  assert.equal(shown.code, 0); // warn below default --fail-on
  assert.match(shown.out, /^::warning file=AGENTS\.md,line=1,/m);
  // Commit that, then --since the parent ref surfaces it the same way.
  git("add", "-A");
  git("commit", "-qm", "touch");
  const since = runCli([root, "--github", "--since", "HEAD~1"]);
  assert.equal(since.code, 0);
  assert.match(since.out, /^::warning file=AGENTS\.md,line=1,/m);
});

test("github: --compile ignores format flags, like --json/--sarif/--junit", () => {
  const root = fixture();
  const src = join(root, "RULES.md");
  const outDir = join(root, "out");
  writeFileSync(src, "# Rules\n\nBe kind.\n");
  const cli = runCli(["--compile", src, "--out", outDir, "--github"]);
  assert.equal(cli.code, 0);
  assert.ok(existsSync(join(outDir, "AGENTS.md")));
  assert.doesNotMatch(cli.out, /::(error|warning|notice)/);
  assert.match(readFileSync(join(outDir, "AGENTS.md"), "utf8"), /Be kind\./);
});
