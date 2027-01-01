import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { lintRepo } from "../src/index.js";

// Real-repository corpus round (2027-01-01): excerpts from 12 public
// repos that were not in the v1.0.0 tuning set, each reproducing a
// false-positive class found by manually adjudicating 116 diagnostics
// (71 rule files; errors 5 -> 0 after fixes). Provenance and the full
// adjudication are in test/corpus/README.md; each excerpt rule file
// carries its source repo/path/lines/commit in a header comment.
const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "../../test/corpus");

test("corpus: real-repo excerpts lint as adjudicated", () => {
  const cases = readdirSync(CORPUS, { withFileTypes: true })
    .filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.ok(cases.length >= 6, `expected corpus cases, got ${cases.join(",")}`);
  for (const name of cases) {
    const dir = join(CORPUS, name);
    const expectedPath = join(dir, "expected.json");
    const expected: Array<{ rule: string; reference: string }> =
      existsSync(expectedPath) ? JSON.parse(readFileSync(expectedPath, "utf8")) : [];
    const got = lintRepo(dir).diagnostics
      .map((d) => ({ rule: d.rule, reference: d.reference }));
    assert.deepEqual(got, expected, `corpus case ${name}`);
  }
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "drift-corpus-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/index.ts"), "export {};");
  writeFileSync(join(root, "package.json"),
    JSON.stringify({ scripts: { build: "tsc", test: "node --test" } }));
  return root;
}
const rules = (root: string) =>
  lintRepo(root).diagnostics.map((d) => `${d.rule}:${d.reference}`);

test("corpus locks: run-selector flags and t/tst aliases stay strict where they should", () => {
  const root = fixture();
  mkdirSync(join(root, "apps/docs"), { recursive: true });
  writeFileSync(join(root, "apps/docs/package.json"),
    JSON.stringify({ name: "docs", scripts: { "test:local": "true" } }));
  // Selector after `run` targets that package: existing script passes,
  // a deleted one still errors (no root fallback masking it).
  writeFileSync(join(root, "AGENTS.md"),
    "Run `pnpm run -F docs test:local` and `pnpm t` and `npm tst`.\n");
  assert.deepEqual(rules(root), []);
  writeFileSync(join(root, "AGENTS.md"),
    "Run `pnpm run -F docs gone` here.\n");
  assert.deepEqual(rules(root), ["missing-script:gone"]);
  // Explicit `pnpm run t` is literal: a script named `t`, not the alias.
  writeFileSync(join(root, "AGENTS.md"), "Run `pnpm run t` here.\n");
  assert.deepEqual(rules(root), ["missing-script:t"]);
  // The alias still requires the `test` script to exist.
  writeFileSync(join(root, "package.json"),
    JSON.stringify({ scripts: { build: "tsc" } }));
  writeFileSync(join(root, "AGENTS.md"), "Run `pnpm t` here.\n");
  assert.deepEqual(rules(root), ["missing-script:test"]);
});

test("corpus locks: bare fixture names pass, multi-segment source refs are not masked", () => {
  const root = fixture();
  mkdirSync(join(root, "crates/x/tests/fixtures/toml"), { recursive: true });
  writeFileSync(join(root, "crates/x/tests/fixtures/toml/width.toml"), "# case\n");
  mkdirSync(join(root, "tasks/coverage/misc/pass"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"),
    "Cases: `width.toml`; put valid syntax in `pass/`.\n");
  assert.deepEqual(rules(root), []);
  // The same names with a directory part are source references: a
  // fixture copy (or a dir under coverage/) must not mask them.
  writeFileSync(join(root, "AGENTS.md"),
    "Real: `src/width.toml` and `tasks/pass`.\n");
  assert.deepEqual(rules(root).sort(),
    ["missing-path:src/width.toml", "missing-path:tasks/pass"]);
});

test("corpus locks: directive slots and polarity need real governance", () => {
  const root = fixture();
  // Module specifier / command head are not manager slots; a real
  // manager conflict on the same shape still flags.
  writeFileSync(join(root, "AGENTS.md"),
    "Never use `bun test` directly. Use pnpm for packages.\n");
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, "test/AGENTS.md"),
    "Use `bun:test` for tests. Use pnpm here too.\n");
  assert.deepEqual(rules(root), []);
  writeFileSync(join(root, "test/AGENTS.md"), "Use bun for packages.\n");
  assert.deepEqual(rules(root), ["conflicting-directive:package-manager:bun"]);
  // Polarity reaches only governed tokens, but governed shapes —
  // including token-before-polarity — still conflict.
  writeFileSync(join(root, "AGENTS.md"),
    "Prefer RAII (`Drop`) over manual cleanup; arena values must be freed explicitly.\n" +
    "`npm test` is required before pushing.\n");
  writeFileSync(join(root, "test/AGENTS.md"),
    "Don't rely on `Drop` in arena code. Never run `npm test` here.\n");
  assert.deepEqual(rules(root), ["conflicting-directive:npm test"]);
});

test("corpus locks: anti-examples, slugs and branch prefixes vs real paths", () => {
  const root = fixture();
  mkdirSync(join(root, "supabase"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), [
    "- `src/` - code (NOT `spec/` - no RSpec here)",
    "Content comes from the `supabase/troubleshooting` repo.",
    "Branch names must start with `claude/`.",
  ].join("\n"));
  assert.deepEqual(rules(root), []);
  // Same tokens without the disambiguating context are path references:
  // a verb between negation and path, a slug-shaped path into an
  // existing root dir, and a bare directory mention all still flag.
  writeFileSync(join(root, "AGENTS.md"), [
    "Do not edit `src/gone.ts` by hand.",
    "See `supabase/troubleshooting` for details.",
    "Put scratch work in `claude/`.",
  ].join("\n"));
  assert.deepEqual(rules(root).sort(), [
    "missing-path:claude/",
    "missing-path:src/gone.ts",
    "missing-path:supabase/troubleshooting",
  ]);
});

test("corpus locks: generated/foo/target exemptions do not swallow source names", () => {
  const root = fixture();
  writeFileSync(join(root, "AGENTS.md"),
    "Generated: `compile_commands.json`, `generated.d.ts`, `tools/x/target`, " +
    "`rust-target/plan.json`; example: `no_foo_bar.rs`.\n");
  assert.deepEqual(rules(root), []);
  writeFileSync(join(root, "AGENTS.md"),
    "Source: `src/target.ts` and `src/food.ts`.\n");
  assert.deepEqual(rules(root).sort(),
    ["missing-path:src/food.ts", "missing-path:src/target.ts"]);
});
