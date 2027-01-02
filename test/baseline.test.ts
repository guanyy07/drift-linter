import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  applyBaseline, buildBaseline, lintRepo, parseBaseline, serializeBaseline,
  ConfigError, type Diagnostic, type LintResult,
} from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function runCli(args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync("node", [CLI, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

const diag = (over: Partial<Diagnostic> = {}): Diagnostic => ({
  file: "AGENTS.md", line: 3, rule: "missing-path", severity: "warn",
  message: "`src/gone.ts` does not exist", reference: "src/gone.ts", ...over,
});
const result = (diagnostics: Diagnostic[]): LintResult => ({ diagnostics, filesChecked: 1 });

test("baseline round-trips and groups duplicates by count", () => {
  const baseline = buildBaseline(result([diag(), diag({ line: 9 }), diag({ reference: "src/other.ts" })]));
  assert.equal(baseline.entries.length, 2);
  assert.equal(baseline.entries.find((e) => e.reference === "src/gone.ts")?.count, 2);
  assert.deepEqual(parseBaseline(serializeBaseline(baseline)), baseline);
  // A baseline re-saved by a Windows editor gains a UTF-8 BOM; that must
  // not turn the ratchet into a hard error.
  assert.deepEqual(parseBaseline("\uFEFF" + serializeBaseline(baseline)), baseline);
});

test("line moves do not resurrect baselined debt; a third copy is new drift", () => {
  const baseline = buildBaseline(result([diag(), diag({ line: 9 })]));
  const moved = applyBaseline(result([diag({ line: 40 }), diag({ line: 41 })]), baseline);
  assert.equal(moved.result.diagnostics.length, 0);
  assert.equal(moved.suppressed.length, 2);
  assert.deepEqual(moved.stale, []);
  const grown = applyBaseline(result([diag(), diag(), diag()]), baseline);
  assert.equal(grown.result.diagnostics.length, 1);
  assert.equal(grown.suppressed.length, 2);
});

test("fixed problems are stale, partially fixed keep the leftover count", () => {
  const baseline = buildBaseline(result([diag(), diag(), diag({ reference: "src/other.ts" })]));
  const outcome = applyBaseline(result([diag()]), baseline);
  assert.equal(outcome.result.diagnostics.length, 0);
  assert.deepEqual(
    outcome.stale.map((e) => [e.reference, e.count]).sort(),
    [["src/gone.ts", 1], ["src/other.ts", 1]],
  );
});

test("parseBaseline rejects junk instead of silently ignoring it", () => {
  for (const bad of [
    "not json",
    JSON.stringify({ version: 2, entries: [] }),
    JSON.stringify({ version: 1, entries: [{ file: "A.md", rule: "nope", reference: "x", count: 1 }] }),
    JSON.stringify({ version: 1, entries: [{ file: "A.md", rule: "missing-path", reference: "x", count: 0 }] }),
    JSON.stringify({ version: 1, entries: [
      { file: "A.md", rule: "missing-path", reference: "x", count: 1 },
      { file: "A.md", rule: "missing-path", reference: "x", count: 1 },
    ] }),
  ]) assert.throws(() => parseBaseline(bad), ConfigError, bad);
});

test("CLI ratchet: update-baseline, then only new drift fails, stale is reported", () => {
  const root = mkdtempSync(join(tmpdir(), "drift-baseline-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
  writeFileSync(join(root, "AGENTS.md"), "See `src/gone.ts`. Build: `npm run build`.\n");

  // Before a baseline exists the drift fails (warn needs --fail-on warn).
  assert.equal(runCli([root, "--fail-on", "warn"]).code, 1);

  const write = runCli([root, "--update-baseline"]);
  assert.equal(write.code, 0, write.out);
  assert.ok(existsSync(join(root, ".drift-baseline.json")));
  assert.match(readFileSync(join(root, ".drift-baseline.json"), "utf8"), /src\/gone\.ts/);

  // Known drift is suppressed; CI is green.
  const green = runCli([root, "--fail-on", "warn"]);
  assert.equal(green.code, 0, green.out);
  assert.match(green.out, /1 known problem\(s\) suppressed/);

  // --no-baseline sees the full picture again.
  assert.equal(runCli([root, "--fail-on", "warn", "--no-baseline"]).code, 1);

  // New drift on top of the baseline fails, known drift stays suppressed.
  writeFileSync(join(root, "AGENTS.md"),
    "See `src/gone.ts` and `src/also-gone.ts`. Build: `npm run build`.\n");
  const red = runCli([root, "--fail-on", "warn"]);
  assert.equal(red.code, 1, red.out);
  assert.match(red.out, /also-gone/);
  assert.doesNotMatch(red.out, /`src\/gone\.ts` does not exist/);

  // Fixing everything leaves a stale baseline that asks to be pruned,
  // and --update-baseline shrinks it to empty.
  writeFileSync(join(root, "AGENTS.md"), "Build: `npm run build`.\n");
  const stale = runCli([root, "--fail-on", "warn"]);
  assert.equal(stale.code, 0, stale.out);
  assert.match(stale.out, /stale entr/);
  assert.equal(runCli([root, "--update-baseline"]).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(root, ".drift-baseline.json"), "utf8")).entries, []);
  assert.equal(lintRepo(root).diagnostics.length, 0);
});
