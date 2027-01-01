import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildInitFiles, loadConfig, validateConfig } from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
const CONFIG_REL = ".drift-linter.json";
const WORKFLOW_REL = ".github/workflows/drift-linter.yml";

function fixture(): string {
  return mkdtempSync(join(tmpdir(), "drift-init-"));
}
function runCli(args: string[], cwd?: string): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync("node", [CLI, ...args],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}
const generated = (rel: string): string =>
  buildInitFiles().find((f) => f.path === rel)!.content;

test("init library: plan is exactly the config and the workflow, deterministic", () => {
  const files = buildInitFiles();
  assert.deepEqual(files.map((f) => f.path), [CONFIG_REL, WORKFLOW_REL]);
  assert.deepEqual(buildInitFiles(), files);
  for (const f of files) assert.ok(f.content.endsWith("\n"), f.path);
});

test("init library: generated config is accepted by validateConfig and loadConfig", () => {
  // Unknown keys are errors, so the scaffold must not smuggle a
  // `_comment` field in — this is the regression guard.
  const parsed = JSON.parse(generated(CONFIG_REL)) as unknown;
  assert.deepEqual(validateConfig(parsed), { exclude: [], severity: {} });
  const root = fixture();
  writeFileSync(join(root, CONFIG_REL), generated(CONFIG_REL));
  assert.deepEqual(loadConfig(root), { exclude: [], severity: {} });
});

test("init library: generated workflow only uses inputs the real Action declares", () => {
  const workflow = generated(WORKFLOW_REL);
  assert.match(workflow, /uses: guanyy07\/drift-linter@/);
  assert.match(workflow, /uses: actions\/checkout@v4/);
  assert.match(workflow, /^on:\n  push:\n  pull_request:$/m);
  // Drift guard: every input the scaffold sets must exist in action.yml,
  // and the pinned ref must support them (format/since are ahead of
  // v1.0.0, hence @main — see the comment in the generated file).
  const actionYml = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../../action.yml"), "utf8");
  const declared = new Set(
    [...actionYml.matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1]));
  const used = [...workflow.matchAll(/^ {10}([a-z-]+):/gm)].map((m) => m[1]);
  assert.ok(used.length > 0);
  for (const input of used)
    assert.ok(declared.has(input), `workflow input "${input}" not in action.yml`);
  if (used.includes("format") || used.includes("since"))
    assert.match(workflow, /uses: guanyy07\/drift-linter@main/);
});

test("init CLI: fresh repo gets both files and a detected-rule-files report", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "# rules\n");
  mkdirSync(join(root, "pkg"));
  writeFileSync(join(root, "pkg/CLAUDE.md"), "# pkg rules\n");
  const cli = runCli(["init", root]);
  assert.equal(cli.code, 0, cli.out);
  assert.equal(readFileSync(join(root, CONFIG_REL), "utf8"), generated(CONFIG_REL));
  assert.equal(readFileSync(join(root, WORKFLOW_REL), "utf8"), generated(WORKFLOW_REL));
  assert.match(cli.out, /wrote .*\.drift-linter\.json/);
  assert.match(cli.out, /wrote .*\.github\/workflows\/drift-linter\.yml/);
  assert.match(cli.out, /detected 2 rule file\(s\)/);
  assert.match(cli.out, /^ {2}AGENTS\.md$/m);
  assert.match(cli.out, /^ {2}pkg\/CLAUDE\.md$/m);
});

test("init CLI: no rule files yet is a hint, not an error", () => {
  const root = fixture();
  const cli = runCli(["init", root]);
  assert.equal(cli.code, 0, cli.out);
  assert.match(cli.out, /no rule files detected yet/);
  assert.ok(existsSync(join(root, CONFIG_REL)));
  assert.ok(existsSync(join(root, WORKFLOW_REL)));
});

test("init CLI: defaults to the current directory", () => {
  const root = fixture();
  const cli = runCli(["init"], root);
  assert.equal(cli.code, 0, cli.out);
  assert.ok(existsSync(join(root, CONFIG_REL)));
  assert.ok(existsSync(join(root, WORKFLOW_REL)));
});

test("init CLI: a differing existing file blocks everything (atomic, exit 2)", () => {
  const root = fixture();
  const mine = '{"exclude":["examples/**"]}\n';
  writeFileSync(join(root, CONFIG_REL), mine);
  const cli = runCli(["init", root]);
  assert.equal(cli.code, 2, cli.out);
  assert.match(cli.out, /refusing to overwrite 1 existing file\(s\)/);
  assert.match(cli.out, /\.drift-linter\.json/);
  assert.match(cli.out, /--force/);
  assert.match(cli.out, /nothing was written/);
  // The other file must not appear either.
  assert.equal(readFileSync(join(root, CONFIG_REL), "utf8"), mine);
  assert.ok(!existsSync(join(root, WORKFLOW_REL)));
  assert.ok(!existsSync(join(root, ".github")));
});

test("init CLI: conflict on the workflow alone also writes no config", () => {
  const root = fixture();
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, WORKFLOW_REL), "name: mine\n");
  const cli = runCli(["init", root]);
  assert.equal(cli.code, 2, cli.out);
  assert.match(cli.out, /drift-linter\.yml/);
  assert.ok(!existsSync(join(root, CONFIG_REL)));
  assert.equal(readFileSync(join(root, WORKFLOW_REL), "utf8"), "name: mine\n");
});

test("init CLI: re-running reports unchanged and exits 0 (CRLF counts as identical)", () => {
  const root = fixture();
  assert.equal(runCli(["init", root]).code, 0);
  const again = runCli(["init", root]);
  assert.equal(again.code, 0, again.out);
  assert.equal((again.out.match(/^unchanged /gm) ?? []).length, 2);
  assert.match(again.out, /already set up/);
  // A Windows checkout (CRLF) of the scaffold is still the scaffold.
  writeFileSync(join(root, WORKFLOW_REL),
    generated(WORKFLOW_REL).replace(/\n/g, "\r\n"));
  const crlf = runCli(["init", root]);
  assert.equal(crlf.code, 0, crlf.out);
  assert.match(crlf.out, /^unchanged .*drift-linter\.yml$/m);
});

test("init CLI: one identical, one missing — writes only the missing one", () => {
  const root = fixture();
  assert.equal(runCli(["init", root]).code, 0);
  rmSync(join(root, WORKFLOW_REL));
  const cli = runCli(["init", root]);
  assert.equal(cli.code, 0, cli.out);
  assert.match(cli.out, /^unchanged .*\.drift-linter\.json$/m);
  assert.match(cli.out, /^wrote .*drift-linter\.yml$/m);
  assert.equal(readFileSync(join(root, WORKFLOW_REL), "utf8"), generated(WORKFLOW_REL));
});

test("init CLI: --force overwrites differing files", () => {
  const root = fixture();
  writeFileSync(join(root, CONFIG_REL), '{"exclude":["examples/**"]}\n');
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, WORKFLOW_REL), "name: mine\n");
  const cli = runCli(["init", root, "--force"]);
  assert.equal(cli.code, 0, cli.out);
  assert.equal(readFileSync(join(root, CONFIG_REL), "utf8"), generated(CONFIG_REL));
  assert.equal(readFileSync(join(root, WORKFLOW_REL), "utf8"), generated(WORKFLOW_REL));
});

test("init CLI: --dry-run prints full contents and writes zero files", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"), "# rules\n");
  const cli = runCli(["init", root, "--dry-run"]);
  assert.equal(cli.code, 0, cli.out);
  assert.ok(cli.out.includes(generated(CONFIG_REL).trimEnd()));
  assert.ok(cli.out.includes(generated(WORKFLOW_REL).trimEnd()));
  assert.match(cli.out, /would write/);
  assert.match(cli.out, /detected 1 rule file\(s\)/);
  assert.ok(!existsSync(join(root, CONFIG_REL)));
  assert.ok(!existsSync(join(root, ".github")));
});

test("init CLI: --dry-run reports conflicts but does not fail the preview", () => {
  const root = fixture();
  const mine = '{"exclude":["examples/**"]}\n';
  writeFileSync(join(root, CONFIG_REL), mine);
  const cli = runCli(["init", root, "--dry-run"]);
  assert.equal(cli.code, 0, cli.out);
  assert.match(cli.out, /conflict: exists with different content/);
  assert.match(cli.out, /--force/);
  assert.equal(readFileSync(join(root, CONFIG_REL), "utf8"), mine);
  assert.ok(!existsSync(join(root, WORKFLOW_REL)));
});

test("init CLI: a directory in the way is blocked even with --force", () => {
  const root = fixture();
  writeFileSync(join(root, ".github"), "not a directory\n");
  const cli = runCli(["init", root, "--force"]);
  assert.equal(cli.code, 2, cli.out);
  assert.match(cli.out, /nothing was written/);
  assert.match(cli.out, /not a directory/);
  assert.ok(!existsSync(join(root, CONFIG_REL)));
});

test("init CLI: lint/compile flags are refused, not ignored", () => {
  const root = fixture();
  for (const args of [
    ["init", root, "--json"],
    ["init", root, "--sarif"],
    ["init", root, "--github"],
    ["init", root, "--fix"],
    ["init", root, "--update-baseline"],
    ["init", root, "--fail-on", "warn"],
    ["init", root, "--compile", "rules.md"],
    ["init", root, "--check"],
    ["init", root, "extra"],
    ["init", join(root, "does-not-exist")],
    [root, "--dry-run"], // --dry-run without init
    ["--compile", "rules.md", "--dry-run"],
  ]) {
    const cli = runCli(args);
    assert.equal(cli.code, 2, `${args.join(" ")}: ${cli.out}`);
    assert.ok(!existsSync(join(root, CONFIG_REL)), args.join(" "));
  }
  assert.match(runCli(["init", root, "--json"]).out, /init cannot combine with --json/);
});

test("init CLI: scaffolded repo lints clean with the generated config", () => {
  const root = fixture();
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/index.ts"), "export {};\n");
  writeFileSync(join(root, "AGENTS.md"), "Entry: `src/index.ts`.\n");
  assert.equal(runCli(["init", root]).code, 0);
  const lint = runCli([root]);
  assert.equal(lint.code, 0, lint.out);
  assert.match(lint.out, /OK \(1 rule file\(s\) checked, no drift\)/);
});

test("init CLI: help documents the subcommand and dry-run semantics", () => {
  const cli = runCli(["--help"]);
  assert.equal(cli.code, 0);
  assert.match(cli.out, /drift-linter init \[repoPath\]/);
  assert.match(cli.out, /--dry-run/);
  assert.match(cli.out, /do not fail\n\s+the preview/);
});
