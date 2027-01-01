import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  formatGitlabCodeQuality, lintRepo,
  type Diagnostic, type GitlabCodeQualityIssue, type LintResult,
} from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "drift-codequality-"));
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

/** The subset GitLab processes, with the types/enum it documents. */
function assertGitlabShape(issues: unknown): GitlabCodeQualityIssue[] {
  assert.ok(Array.isArray(issues), "report is a JSON array");
  for (const issue of issues as GitlabCodeQualityIssue[]) {
    assert.deepEqual(Object.keys(issue).sort(),
      ["check_name", "description", "fingerprint", "location", "severity"]);
    assert.equal(typeof issue.description, "string");
    assert.ok(issue.description.length > 0);
    assert.match(issue.check_name, /^drift-linter\/[a-z-]+$/);
    assert.match(issue.fingerprint, /^[0-9a-f]{32}$/); // MD5 hex, as GitLab exemplifies
    assert.ok(["info", "minor", "major", "critical", "blocker"].includes(issue.severity));
    assert.deepEqual(Object.keys(issue.location).sort(), ["lines", "path"]);
    assert.equal(typeof issue.location.path, "string");
    assert.ok(!issue.location.path.startsWith("./"), "path is repo-relative, no ./");
    assert.ok(!issue.location.path.includes("\\"), "path separators are /");
    assert.ok(Number.isInteger(issue.location.lines.begin));
    assert.ok(issue.location.lines.begin >= 1);
  }
  return issues as GitlabCodeQualityIssue[];
}

test("codequality: clean run is an empty array (no placeholder), exit 0, no BOM", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "Entry: `src/index.ts`. Build: `npm run build`.\n");
  assert.deepEqual(formatGitlabCodeQuality(lintRepo(root)), []);
  const cli = runCli([root, "--codequality"]);
  assert.equal(cli.code, 0);
  // The GitLab parser rejects a byte order mark at the start of the file.
  assert.ok(cli.out.startsWith("["), JSON.stringify(cli.out.slice(0, 10)));
  assert.deepEqual(assertGitlabShape(JSON.parse(cli.out)), []);
});

test("codequality: error -> major, warn -> minor, with namespaced check and location", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"),
    "[gone](docs/gone.md)\nSee `src/removed.ts`.\n"); // dead-link error + missing-path warn
  const cli = runCli([root, "--codequality"]);
  assert.equal(cli.code, 1);
  const issues = assertGitlabShape(JSON.parse(cli.out));
  assert.equal(issues.length, 2);
  assert.equal(issues[0].check_name, "drift-linter/dead-link");
  assert.equal(issues[0].severity, "major");
  assert.deepEqual(issues[0].location, { path: "AGENTS.md", lines: { begin: 1 } });
  assert.match(issues[0].description, /docs\/gone\.md/);
  assert.equal(issues[1].check_name, "drift-linter/missing-path");
  assert.equal(issues[1].severity, "minor");
  assert.deepEqual(issues[1].location, { path: "AGENTS.md", lines: { begin: 2 } });
  // Nested rule files keep their repo-relative path for MR-diff matching.
  const nested = formatGitlabCodeQuality(result([diag({ file: "pkg/AGENTS.md" })]));
  assert.equal(nested[0].location.path, "pkg/AGENTS.md");
});

test("codequality: --fail-on never changes severity; exit code does the failing", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "See `src/removed.ts`.\n"); // warn only
  const relaxed = runCli([root, "--codequality"]);
  assert.equal(relaxed.code, 0);
  assert.equal(assertGitlabShape(JSON.parse(relaxed.out))[0].severity, "minor");
  const strict = runCli([root, "--codequality", "--fail-on", "warn"]);
  assert.equal(strict.code, 1);
  assert.equal(assertGitlabShape(JSON.parse(strict.out))[0].severity, "minor");
});

test("codequality: fingerprint survives line/message/severity edits, duplicates differ", () => {
  const [a] = formatGitlabCodeQuality(result([diag()]));
  // Same problem moved down the file, reworded, and promoted: GitLab
  // must still see it as the pre-existing finding, not a new one.
  const [moved] = formatGitlabCodeQuality(result([
    diag({ line: 40, message: "reworded entirely", severity: "error" })]));
  assert.equal(moved.fingerprint, a.fingerprint);
  assert.equal(moved.location.lines.begin, 40);
  // A different reference or rule is a different finding.
  const [otherRef] = formatGitlabCodeQuality(result([diag({ reference: "src/other.ts" })]));
  const [otherRule] = formatGitlabCodeQuality(result([diag({ rule: "dead-link" })]));
  assert.notEqual(otherRef.fingerprint, a.fingerprint);
  assert.notEqual(otherRule.fingerprint, a.fingerprint);
  // Identical diagnostics get distinct fingerprints (occurrence count),
  // so GitLab does not collapse two copies into one.
  const dup = formatGitlabCodeQuality(result([diag(), diag({ line: 9 })]));
  assert.equal(dup[0].fingerprint, a.fingerprint);
  assert.notEqual(dup[1].fingerprint, dup[0].fingerprint);
  // Deterministic across runs.
  assert.deepEqual(formatGitlabCodeQuality(result([diag()])), [a]);
});

test("codequality: suggestion folds into description (no field of its own in GitLab's subset)", () => {
  const [moved] = formatGitlabCodeQuality(result([diag({
    suggestion: "ui/gone.ts", suggestionSource: "moved-file" })]));
  assert.match(moved.description, /Suggestion: "ui\/gone\.ts" \(moved-file; not auto-fixable\)/);
  const [renamed] = formatGitlabCodeQuality(result([diag({
    suggestion: "src/new.ts", suggestionSource: "git-rename", fix: "src/new.ts" })]));
  assert.match(renamed.description, /Renamed to "src\/new\.ts" — run drift-linter --fix/);
  const [plain] = formatGitlabCodeQuality(result([diag()]));
  assert.doesNotMatch(plain.description, /Suggestion|Renamed/);
});

test("codequality: untrusted text is capped/sanitised; path and line are normalised", () => {
  const [issue] = formatGitlabCodeQuality(result([diag({
    file: "./pkg\\AGENTS.md",
    line: 0,
    message: `boom\u0000\uD800 ${"😀".repeat(2000)}`,
    suggestion: "ui/gone.ts", suggestionSource: "moved-file",
  })]));
  assertGitlabShape([issue]);
  assert.equal(issue.location.path, "pkg/AGENTS.md");
  assert.equal(issue.location.lines.begin, 1); // never 0/negative/fractional
  assert.doesNotMatch(issue.description, /\u0000/);
  assert.doesNotMatch(issue.description,
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  assert.match(issue.description, /\[truncated\]/);
  // The actionable suggestion survives truncation of the message.
  assert.match(issue.description, /Suggestion: "ui\/gone\.ts"/);
  assert.ok(Array.from(issue.description).length < 1000);
  // The whole report round-trips through JSON (what GitLab parses).
  assert.deepEqual(JSON.parse(JSON.stringify([issue])), [issue]);
});

test("codequality: mutually exclusive with other formats, refused with --fix/--update-baseline/init", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "Entry: `src/index.ts`.\n");
  for (const other of ["--json", "--sarif", "--junit", "--github"]) {
    const cli = runCli([root, "--codequality", other]);
    assert.equal(cli.code, 2, other);
    assert.match(cli.out, /mutually exclusive/);
  }
  const fix = runCli([root, "--codequality", "--fix"]);
  assert.equal(fix.code, 2);
  assert.match(fix.out, /--fix cannot combine with .*--codequality/);
  const update = runCli([root, "--codequality", "--update-baseline"]);
  assert.equal(update.code, 2);
  assert.match(update.out, /--update-baseline cannot combine with .*--codequality/);
  assert.ok(!existsSync(join(root, ".drift-baseline.json")),
    "refused --update-baseline writes nothing");
  const init = runCli(["init", root, "--codequality"]);
  assert.equal(init.code, 2);
  assert.match(init.out, /init cannot combine with --codequality/);
});

test("codequality: composes with baseline (suppressed drift reports as clean)", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "[gone](docs/gone.md)\n");
  assert.equal(runCli([root, "--update-baseline"]).code, 0);
  const cli = runCli([root, "--codequality"]);
  assert.equal(cli.code, 0);
  assert.deepEqual(assertGitlabShape(JSON.parse(cli.out)), []);
  // --no-baseline brings the finding back.
  const full = runCli([root, "--codequality", "--no-baseline"]);
  assert.equal(full.code, 1);
  assert.equal(assertGitlabShape(JSON.parse(full.out)).length, 1);
});
