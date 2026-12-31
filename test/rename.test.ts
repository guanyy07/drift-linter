import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { applyFixes, lintRepo, parseGitRenames } from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "drift-rename-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

function runCli(args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync("node", [CLI, ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

function git(root: string, args: string[]): void {
  execFileSync("git", ["-C", root, ...args],
    { stdio: "ignore", env: { ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

// ------------------------------------------------------------- parsing

test("parseGitRenames: chains resolve, newest wins, copies/quoted skipped", () => {
  // Newest first, as the CLI feeds it: B->C is newer than A->B.
  const renames = parseGitRenames([
    "R100\tsrc/b.ts\tsrc/c.ts",
    "R087\tsrc/a.ts\tsrc/b.ts",
    "C100\tsrc/x.ts\tsrc/y.ts",          // copy: original still exists
    "M\tsrc/z.ts",
    'R100\t"docs/\\344\\270\\255.md"\tdocs/new.md', // git-quoted: skip
    "R100\tsrc/a.ts\tsrc/other.ts",      // older rename of a.ts: ignore
  ]);
  assert.equal(renames.get("src/b.ts"), "src/c.ts");
  assert.equal(renames.get("src/a.ts"), "src/c.ts"); // chain A->B->C
  assert.equal(renames.has("src/x.ts"), false);
  assert.equal(renames.size, 2);
});

// ---------------------------------------------------------- suggestions

test("git rename: dead reference carries suggestion + fix, relative style kept", () => {
  const root = fixture({
    "AGENTS.md": "Entry: `src/old-name.ts`.\n",
    "docs/AGENTS.md": "See [guide](../guides/start.md) and `../src/old-name.ts`.\n",
    "src/new-name.ts": "export {};",
    "guides/intro.md": "# hi",
  });
  const r = lintRepo(root, { renames: {
    "src/old-name.ts": "src/new-name.ts",
    "guides/start.md": "guides/intro.md",
  } });
  const byRef = new Map(r.diagnostics.map((d) => [d.reference, d]));
  const rootRef = byRef.get("src/old-name.ts")!;
  assert.equal(rootRef.suggestion, "src/new-name.ts");
  assert.equal(rootRef.suggestionSource, "git-rename");
  assert.equal(rootRef.fix, "src/new-name.ts");
  assert.match(rootRef.message, /moved to "src\/new-name\.ts"/);
  const relRef = byRef.get("../src/old-name.ts")!;
  assert.equal(relRef.suggestion, "src/new-name.ts");
  assert.equal(relRef.fix, "../src/new-name.ts");
  const link = byRef.get("../guides/start.md")!;
  assert.equal(link.rule, "dead-link");
  assert.equal(link.fix, "../guides/intro.md");
});

test("git rename to a since-deleted target suggests nothing", () => {
  const root = fixture({ "AGENTS.md": "`src/gone.ts`\n" });
  const r = lintRepo(root, { renames: { "src/gone.ts": "src/also-gone.ts" } });
  assert.equal(r.diagnostics.length, 1);
  assert.equal(r.diagnostics[0].suggestion, undefined);
  assert.equal(r.diagnostics[0].fix, undefined);
});

test("unanimous directory rename fixes files under it; split votes do not", () => {
  const root = fixture({
    "AGENTS.md": "`lib/old/a.ts` `lib/old/` `lib/split/x.ts`\n",
    "lib/new/a.ts": "export {};",
    "lib/new/b.ts": "export {};",
    "lib/one/x.ts": "export {};",
    "lib/two/y.ts": "export {};",
  });
  const r = lintRepo(root, { renames: {
    "lib/old/a.ts": "lib/new/a.ts",
    "lib/old/b.ts": "lib/new/b.ts",
    "lib/split/x.ts": "lib/one/x.ts",
    "lib/split/y.ts": "lib/two/y.ts",
  } });
  const byRef = new Map(r.diagnostics.map((d) => [d.reference, d]));
  // a.ts itself is an exact rename; the directory ref rides the dir vote.
  assert.equal(byRef.get("lib/old/a.ts")!.fix, "lib/new/a.ts");
  assert.equal(byRef.get("lib/old/")!.suggestion, "lib/new");
  assert.equal(byRef.get("lib/old/")!.fix, "lib/new/");
  // x.ts exact rename still fixes even though its directory split.
  assert.equal(byRef.get("lib/split/x.ts")!.fix, "lib/one/x.ts");
});

test("moved-file heuristic: unique basename suggests but never fixes", () => {
  const root = fixture({
    "AGENTS.md": "`src/deep/unique-widget.ts` `src/ambiguous.ts` `src/index.ts`\n",
    "packages/ui/unique-widget.ts": "export {};",
    "a/ambiguous.ts": "export {};",
    "b/ambiguous.ts": "export {};",
    "lib/index.ts": "export {};",
  });
  const r = lintRepo(root);
  const byRef = new Map(r.diagnostics.map((d) => [d.reference, d]));
  const moved = byRef.get("src/deep/unique-widget.ts")!;
  assert.equal(moved.suggestion, "packages/ui/unique-widget.ts");
  assert.equal(moved.suggestionSource, "moved-file");
  assert.equal(moved.fix, undefined);
  // Ambiguous basename and generic names stay silent.
  assert.equal(byRef.get("src/ambiguous.ts")!.suggestion, undefined);
  assert.equal(byRef.get("src/index.ts")!.suggestion, undefined);
});

test("same-stem heuristic: cited .js, on-disk .ts in the same directory", () => {
  const root = fixture({
    "AGENTS.md": "[impl](src/widget.js)\n",
    "src/widget.ts": "export {};",
  });
  const r = lintRepo(root);
  assert.equal(r.diagnostics.length, 1);
  assert.equal(r.diagnostics[0].suggestion, "src/widget.ts");
  assert.equal(r.diagnostics[0].suggestionSource, "same-stem");
  assert.equal(r.diagnostics[0].fix, undefined);
});

test("fixture files never become moved-file suggestions", () => {
  const root = fixture({
    "AGENTS.md": "`src/only-in-fixtures.ts`\n",
    "test/fixtures/only-in-fixtures.ts": "export {};",
  });
  const r = lintRepo(root);
  assert.equal(r.diagnostics[0].suggestion, undefined);
});

// ---------------------------------------------------------------- fixes

test("applyFixes rewrites only the diagnostic line, whole-path only", () => {
  const root = fixture({
    "AGENTS.md":
      "Old: `src/old.ts` and again `src/old.ts`.\n" +
      "Not this: `src/old.ts.bak` or `vendor/src/old.ts`.\n" +
      "Sentence end src/old.ts. Line cite `src/old.ts:12`.\n",
    "src/new.ts": "export {};",
  });
  const r = lintRepo(root, { renames: { "src/old.ts": "src/new.ts" } });
  const outcome = applyFixes(root, r);
  assert.equal(outcome.skipped.length, 0);
  const content = readFileSync(join(root, "AGENTS.md"), "utf8");
  assert.equal(content,
    "Old: `src/new.ts` and again `src/new.ts`.\n" +
    "Not this: `src/old.ts.bak` or `vendor/src/old.ts`.\n" +
    "Sentence end src/new.ts. Line cite `src/new.ts:12`.\n");
  assert.ok(outcome.applied.length >= 2);
});

test("applyFixes refuses symlinks and stale results, skips heuristics", () => {
  const root = fixture({
    "REAL.md": "`src/old.ts` `src/deep/unique-widget.ts`\n",
    "src/new.ts": "export {};",
    "ui/unique-widget.ts": "export {};",
  });
  const r = lintRepo(root, { config: { ruleFiles: ["REAL.md"] },
    renames: { "src/old.ts": "src/new.ts" } });
  // Heuristic diagnostic carries no fix, so only the rename is attempted.
  const outcome = applyFixes(root, r);
  assert.equal(outcome.applied.length, 1);
  assert.match(readFileSync(join(root, "REAL.md"), "utf8"), /src\/new\.ts/);
  // Stale: same result applied again finds nothing to rewrite.
  const again = applyFixes(root, r);
  assert.equal(again.applied.length, 0);
  assert.equal(again.skipped.length, 1);
  assert.match(again.skipped[0].reason, /stale/);
  // Symlinked rule file is refused outright.
  symlinkSync(join(root, "REAL.md"), join(root, "AGENTS.md"));
  const linkOutcome = applyFixes(root, {
    filesChecked: 1,
    diagnostics: [{
      file: "AGENTS.md", line: 1, rule: "missing-path", severity: "warn",
      message: "x", reference: "src/new.ts",
      suggestion: "src/newer.ts", suggestionSource: "git-rename",
      fix: "src/newer.ts",
    }],
  });
  assert.equal(linkOutcome.applied.length, 0);
  assert.equal(linkOutcome.skipped.length, 1);
  assert.match(linkOutcome.skipped[0].reason, /symlink/);
});

// ------------------------------------------------------------------ CLI

test("CLI --fix updates a renamed reference in a real git repo", () => {
  const root = fixture({
    "AGENTS.md": "Entry: `src/old-name.ts`. Build: `npm run build`.\n",
    "src/old-name.ts": "export const x = 1;\n",
    "package.json": JSON.stringify({ scripts: { build: "tsc" } }),
  });
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "init"]);
  git(root, ["mv", "src/old-name.ts", "src/new-name.ts"]);
  git(root, ["commit", "-qm", "rename"]);

  // Plain lint already names the new home.
  const lint = runCli([root]);
  assert.match(lint.out, /moved to "src\/new-name\.ts"/);

  const fixed = runCli([root, "--fix"]);
  assert.equal(fixed.code, 0, fixed.out);
  assert.match(fixed.out, /fixed AGENTS\.md:1 {2}src\/old-name\.ts -> src\/new-name\.ts/);
  assert.match(readFileSync(join(root, "AGENTS.md"), "utf8"), /src\/new-name\.ts/);
  assert.ok(existsSync(join(root, "src/new-name.ts")));
});

test("CLI --fix never applies heuristic suggestions; JSON carries them", () => {
  const root = fixture({
    "AGENTS.md": "`src/deep/unique-widget.ts`\n",
    "ui/unique-widget.ts": "export {};",
  });
  const fixed = runCli([root, "--fix"]);
  assert.match(fixed.out, /no git-confirmed renames/);
  assert.match(readFileSync(join(root, "AGENTS.md"), "utf8"), /src\/deep/);
  const json = runCli([root, "--json"]);
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.diagnostics[0].suggestion, "ui/unique-widget.ts");
  assert.equal(parsed.diagnostics[0].fix, undefined);
  // --fix refuses combinations that would hide what it did.
  assert.equal(runCli([root, "--fix", "--json"]).code, 2);
});
