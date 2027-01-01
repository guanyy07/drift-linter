import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { formatJunit, lintRepo, type LintResult } from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "drift-junit-"));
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
/** Suite counts must agree with the testcase nodes actually emitted. */
function assertCounts(xml: string): { tests: number; failures: number; skipped: number } {
  const suite = xml.match(/<testsuite [^>]*tests="(\d+)" failures="(\d+)" errors="0" skipped="(\d+)"/);
  assert.ok(suite, "testsuite with counts");
  const counts = { tests: +suite[1], failures: +suite[2], skipped: +suite[3] };
  assert.equal(counts.tests, (xml.match(/<testcase /g) ?? []).length);
  assert.equal(counts.failures, (xml.match(/<failure /g) ?? []).length);
  assert.equal(counts.skipped, (xml.match(/<skipped /g) ?? []).length);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  return counts;
}

test("junit: clean run emits one passing testcase, exit 0", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "Entry: `src/index.ts`. Build: `npm run build`.\n");
  const xml = formatJunit(lintRepo(root));
  assert.deepEqual(assertCounts(xml), { tests: 1, failures: 0, skipped: 0 });
  assert.match(xml, /<testcase classname="drift-linter" name="no drift"/);
  const cli = runCli([root, "--junit"]);
  assert.equal(cli.code, 0);
  assert.deepEqual(assertCounts(cli.out), { tests: 1, failures: 0, skipped: 0 });
});

test("junit: warn-only is skipped (not failure) under --fail-on error, failure under warn", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "See `src/removed.ts`.\n"); // missing-path warn
  const result = lintRepo(root);
  assert.deepEqual(result.diagnostics.map((d) => d.severity), ["warn"]);

  const relaxed = formatJunit(result); // default failOn: error
  assert.deepEqual(assertCounts(relaxed), { tests: 1, failures: 0, skipped: 1 });
  assert.match(relaxed, /below --fail-on error, not failing/);
  assert.match(relaxed, /<system-out>AGENTS\.md:1 {2}warn {2}missing-path/);
  assert.equal(runCli([root, "--junit"]).code, 0); // XML and exit code agree

  const strict = formatJunit(result, { failOn: "warn" });
  assert.deepEqual(assertCounts(strict), { tests: 1, failures: 1, skipped: 0 });
  assert.equal(runCli([root, "--junit", "--fail-on", "warn"]).code, 1);
});

test("junit: errors fail, warnings skip, in the same report; exit 1", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"),
    "[gone](docs/gone.md)\nSee `src/removed.ts`.\n"); // dead-link error + missing-path warn
  const cli = runCli([root, "--junit"]);
  assert.equal(cli.code, 1);
  assert.deepEqual(assertCounts(cli.out), { tests: 2, failures: 1, skipped: 1 });
  assert.match(cli.out, /<testcase classname="AGENTS\.md" name="dead-link: docs\/gone\.md"/);
  // Attribute whitespace is collapsed to single spaces; the body keeps the text form.
  assert.match(cli.out, /<failure message="AGENTS\.md:1 error dead-link/);
  // --fail-on warn promotes the warning to a failure too.
  const strict = runCli([root, "--junit", "--fail-on", "warn"]);
  assert.equal(strict.code, 1);
  assert.deepEqual(assertCounts(strict.out), { tests: 2, failures: 2, skipped: 0 });
});

test("junit: name/classname carry no line number; duplicates get occurrence suffixes", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"),
    "Intro.\n[gone](docs/gone.md)\nMore.\n[gone again](docs/gone.md)\n");
  const xml = formatJunit(lintRepo(root));
  assert.deepEqual(assertCounts(xml), { tests: 2, failures: 2, skipped: 0 });
  assert.match(xml, /name="dead-link: docs\/gone\.md"/);
  assert.match(xml, /name="dead-link: docs\/gone\.md \(#2\)"/);
  // Line numbers live in the failure body/message, not the identity.
  assert.match(xml, /AGENTS\.md:2 {2}error/);
  assert.match(xml, /AGENTS\.md:4 {2}error/);
});

test("junit: XML-unsafe diagnostic text is escaped, sanitised and truncated safely", () => {
  const evil: LintResult = {
    filesChecked: 1,
    diagnostics: [{
      file: 'AGENTS".md',
      line: 3,
      rule: "missing-path",
      severity: "error",
      reference: "a]]>b<c>&\"'\u0000\u0008\u000b\u000c\u001f\uFFFE\uFFFF\uD800x",
      message: `boom ]]> <tag> & "quotes"\nsecond line\u0001 ${"😀".repeat(3000)}`,
      suggestion: "docs/real.md",
      suggestionSource: "moved-file",
    }],
  };
  const xml = formatJunit(evil);
  assert.deepEqual(assertCounts(xml), { tests: 1, failures: 1, skipped: 0 });
  // No XML 1.0-illegal characters survive (controls, FFFE/FFFF, lone surrogates).
  assert.doesNotMatch(xml, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\uFFFE\uFFFF]/);
  assert.doesNotMatch(xml, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  assert.match(xml, /\uFFFD/);
  // No CDATA, and a literal ]]> can never appear (the > is escaped).
  assert.doesNotMatch(xml, /<!\[CDATA\[|\]\]>/);
  assert.match(xml, /\]\]&gt;/);
  assert.match(xml, /&lt;tag&gt; &amp; &quot;quotes&quot;/);
  // Attributes stay on one line and are length-capped.
  for (const line of xml.split("\n"))
    if (line.includes("<testcase") || line.includes("<failure"))
      assert.ok(line.length < 1200, `attribute line too long: ${line.length}`);
  assert.match(xml, /\[truncated\]/);
  // Suggestion is carried in the failure body.
  assert.match(xml, /suggestion: docs\/real\.md \(moved-file\)/);
});

test("junit: --junit is mutually exclusive with --json/--sarif/--fix/--update-baseline", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "Entry: `src/index.ts`.\n");
  assert.equal(runCli([root, "--junit", "--json"]).code, 2);
  assert.equal(runCli([root, "--junit", "--sarif"]).code, 2);
  assert.equal(runCli([root, "--json", "--sarif"]).code, 2);
  assert.equal(runCli([root, "--junit", "--fix"]).code, 2);
  assert.equal(runCli([root, "--junit", "--update-baseline"]).code, 2);
});
