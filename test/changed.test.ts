import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  applyChangedOnly, type Diagnostic, type LintResult,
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

test("changed-only keeps drift in a changed rule file, hides the rest", () => {
  const out = applyChangedOnly(
    result([diag(), diag({ file: "docs/AGENTS.md", reference: "docs/x.ts" })]),
    ["AGENTS.md"],
  );
  assert.equal(out.result.diagnostics.length, 1);
  assert.equal(out.hidden.length, 1);
  assert.equal(out.result.filesChecked, 1);
});

test("a deleted/renamed referenced path surfaces even if the rule file is untouched", () => {
  // Reference resolved relative to the rule file's directory and to root.
  const nested = diag({ file: "packages/a/AGENTS.md", reference: "src/gone.ts" });
  assert.equal(applyChangedOnly(result([nested]), ["packages/a/src/gone.ts"]).hidden.length, 0);
  assert.equal(applyChangedOnly(result([nested]), ["src/gone.ts"]).hidden.length, 0);
  assert.equal(applyChangedOnly(result([nested]), ["src/other.ts"]).hidden.length, 1);
  // Directory references: a change under the referenced dir, or of a
  // parent dir of the reference, both count.
  const dirRef = diag({ reference: "docs/legacy" });
  assert.equal(applyChangedOnly(result([dirRef]), ["docs/legacy/a.md"]).hidden.length, 0);
  assert.equal(applyChangedOnly(result([diag()]), ["src"]).hidden.length, 0);
});

test("missing-script surfaces when a script manifest changes; config change surfaces all", () => {
  const script = diag({ rule: "missing-script", reference: "build" });
  assert.equal(applyChangedOnly(result([script]), ["packages/a/package.json"]).hidden.length, 0);
  assert.equal(applyChangedOnly(result([script]), ["src/index.ts"]).hidden.length, 1);
  assert.equal(applyChangedOnly(result([diag(), script]), [".drift-linter.json"]).hidden.length, 0);
  // A script name that looks like a path fragment must not match files.
  assert.equal(applyChangedOnly(result([script]), ["build/output.js"]).hidden.length, 1);
});

function gitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "drift-changed-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
      { encoding: "utf8" });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
  writeFileSync(join(root, "src", "keep.ts"), "export {};\n");
  // Pre-existing drift: src/gone.ts never existed.
  writeFileSync(join(root, "AGENTS.md"), "See `src/gone.ts` and `src/keep.ts`. Run `npm run build`.\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

test("CLI --changed-only: clean tree hides pre-existing drift, touching the target surfaces it", () => {
  const root = gitRepo();
  const clean = runCli([root, "--changed-only", "--fail-on", "warn"]);
  assert.equal(clean.code, 0, clean.out);
  assert.match(clean.out, /changed-only: 0 changed file\(s\); 1 pre-existing problem\(s\) hidden/);

  // Rename the referenced file away: AGENTS.md untouched, drift is new.
  renameSync(join(root, "src", "keep.ts"), join(root, "src", "kept.ts"));
  const renamed = runCli([root, "--changed-only", "--fail-on", "warn", "--json"]);
  assert.equal(renamed.code, 1, renamed.out);
  const parsed = JSON.parse(renamed.out);
  assert.deepEqual(parsed.diagnostics.map((d: Diagnostic) => d.reference), ["src/keep.ts"]);
  assert.equal(parsed.changedOnly.hidden, 1);
});

test("CLI --since compares against a ref; bad usage is exit 2, not a silent pass", () => {
  const root = gitRepo();
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
      { encoding: "utf8" });
  writeFileSync(join(root, "src", "new.ts"), "export {};\n");
  git("add", "-A");
  git("commit", "-qm", "add new.ts");
  // Nothing rule-related changed since HEAD~1: pre-existing drift hidden.
  assert.equal(runCli([root, "--since", "HEAD~1", "--fail-on", "warn"]).code, 0);
  assert.equal(runCli([root, "--since", "no-such-ref"]).code, 2);
  assert.equal(runCli([root, "--since", "--upload-pack=x"]).code, 2);
  assert.equal(runCli([root, "--changed-only", "--update-baseline"]).code, 2);
  const notGit = mkdtempSync(join(tmpdir(), "drift-nogit-"));
  writeFileSync(join(notGit, "AGENTS.md"), "See `src/gone.ts`.\n");
  const res = runCli([notGit, "--changed-only"]);
  assert.equal(res.code, 2, res.out);
  assert.match(res.out, /needs a git repository/);
});
